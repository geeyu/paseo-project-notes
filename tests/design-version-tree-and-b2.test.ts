import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  addComment,
  addManualArtboard,
  approveDesign as approveDesignRpc,
  deleteComment,
  deleteManualArtboard,
  discardRevision as discardRevisionRpc,
  editText,
  exportDesign,
  forkDesignVersion,
  getArtboardSource,
  getDesign,
  importDesign,
  moveArtboard,
  moveElement,
  runDesignGate,
  saveArtboardContent,
  saveDesignVersion,
  saveTweaks,
  setPrimaryDesignVersion,
  startRevision as startRevisionRpc,
  switchDesignVersion,
  syncRevisionToDev,
  updateComment,
  updateManualArtboard,
} from "../shared/canvas/rpc";
import { deriveVersionTree } from "../shared/canvas/design";
import { designStatusSchema } from "../shared/launch";
import { INBOX_PROJECT_ID } from "../shared/schema";
import { AdminService, getAdminSchemaManifest } from "../server/admin-service";
import { computeDesignDiffForDir } from "../server/canvas/baseline-diff";
import { checkPages } from "../server/canvas/check";
import { registerHandlers } from "../server/canvas/handlers";
import { ConflictError, isBlocksTemplateHtml } from "../server/canvas/page-ops";
import { addArtboard } from "../server/canvas/store";
import { statKey } from "../server/canvas/store-core";
import { createDesignTools } from "../server/canvas/tools";
import {
  addDecision,
  approveDesign,
  discardRevision,
  readWorkflowFromDir,
  reconcileDesignWorkflow,
  reopenDecision,
  resolveDecision,
  startRevision,
} from "../server/canvas/workflow-store";
import { runCli } from "../server/cli";
import { DesignStatusService } from "../server/design-status";
import {
  captureRevisionSnapshot,
  copyDesignTree,
  createBlankDesignInLibrary,
  createLibraryDesign,
  designLibraryRoot,
  fingerprintDesignDir,
  forkVersionNode,
  readDesignMeta,
  renameLibraryDesign,
  resolveRevisionSnapshotDir,
  resolveVersionSnapshotDir,
  restoreDesignSnapshot,
  saveVersionNode,
  setPrimaryVersionNode,
  snapshotDesign,
  switchVersionNode,
} from "../server/design-library";
import { fingerprintDesignWorkingTreeCached, resolveSafeSubdir } from "../server/design-library/version-tree";
import { runDataDoctor } from "../server/doctor";
import { loadLocaleFromDisk } from "../server/i18n-server";
import { buildDesignLibraryView } from "../server/design-library-view";
import { ActiveAgentsGuard, checkGitWorkspaceClean } from "../server/git-gate";
import { LaunchService } from "../server/launch";
import { LinkStore } from "../server/links";
import { resolveEffectiveDesignArchived } from "../server/projections/design-catalog-projection";
import { createRuntimeConfig } from "../server/runtime-config";
import { DesignWorkflowService } from "../server/services/design-workflow-service";
import { createSqliteWalWatcher, WorkspaceStateBus } from "../server/state-bus";
import { BoardStore, pluginDataRoot } from "../server/store";
import { TaxonomyStore } from "../server/taxonomy";
import { closeUnifiedDb, openUnifiedDb, unifiedDbPath } from "../server/unified-db";

const execFileAsync = promisify(execFile);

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

      // Verify single-tx SQLite persistence of entity_links (SSOT) & design_records (local UI overrides only).
      const idx = await links.snapshotIndex();
      const ref = `${created.key}/${created.slug}`;
      expect(idx.projectByDesign.get(ref)).toBe("pool:arch");
      expect((idx.tasksByDesign.get(ref) ?? []).map(t => t.taskId).sort()).toEqual([
        "11111111-1111-4111-8111-111111111111",
        "22222222-2222-4222-8222-222222222222",
      ]);
      const metas = await readDesignMeta(env);
      expect(metas[ref]?.poolId).toBeUndefined();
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

      // A-P0-1: Agents cannot change canonical primary version via design_mutate; only users can.
      await expect(
        admin.mutateDesign({ op: "set_primary_version", designId: d.designId, versionId: forked.versionNode.id }),
      ).rejects.toThrow("FORBIDDEN_AGENT_ACTION");
      const primary = await setPrimaryVersionNode(d.directory, forked.versionNode.id, { createdBy: "user", env });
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

      // P1-4 / P1-2: doctor warns (non-fatal) on pure unindexed disk folders, fails on ghost design_records, and stays strictly read-only.
      const orphanDir = path.join(designLibraryRoot(env), "dsn-orphan1", "unindexed-ui");
      await mkdir(orphanDir, { recursive: true });
      await writeFile(path.join(orphanDir, "design.json"), JSON.stringify({ version: 1, title: "Orphan", kind: "prototype", artboards: [] }), "utf8");
      const doctorAfterOrphan = runDataDoctor(env);
      const driftCheck = doctorAfterOrphan.checks.find(c => c.id === "design-disk-consistency");
      expect(driftCheck?.status).toBe("warn");
      expect(doctorAfterOrphan.passed).toBe(true);
      expect(doctorAfterOrphan.summary.warn).toBeGreaterThanOrEqual(1);

      // Ghost DB design_records row pointing to a non-existent disk directory MUST report fail, and read-only doctor never mutates DB rows.
      const rwDb = openUnifiedDb(dataRoot, env);
      rwDb.prepare(
        "INSERT INTO design_records (id, design_key, slug, dismissed_needs_you_at, updated_at) VALUES ('dsn-ghost/missing', 'dsn-ghost', 'missing', '2026-12-30T00:00:00.000Z', ?)",
      ).run("2026-12-30T00:00:00.000Z");
      const doctorAfterGhost = runDataDoctor(env);
      expect(doctorAfterGhost.checks.find(c => c.id === "design-disk-consistency")?.status).toBe("fail");
      expect(doctorAfterGhost.passed).toBe(false);
      // Confirm read-only doctor did NOT run write migrations or alter the DB row
      const stillPresent = rwDb
        .prepare("SELECT dismissed_needs_you_at FROM design_records WHERE id = 'dsn-ghost/missing'")
        .get() as { dismissed_needs_you_at: string | null } | undefined;
      expect(stillPresent?.dismissed_needs_you_at).toBe("2026-12-30T00:00:00.000Z");
    } finally {
      if (prevHome === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = prevHome;
    }
  });

  it("Blue-Team A-P0-1 & A-P0-4: blocks agent version-tree privilege escalation, syncs stateHistory+SQLite on fork/switch downgrade, enforces approve preconditions & lock TOCTOU", async () => {
    const { home, dataRoot, env } = await makeIsolatedEnv("pn-blue-p0-14-");
    const prevHome = process.env.PASEO_HOME;
    process.env.PASEO_HOME = home;
    try {
      const boards = new BoardStore(path.join(dataRoot, "boards"));
      const taxonomy = new TaxonomyStore(dataRoot);
      const links = new LinkStore({ file: path.join(dataRoot, "links.json"), env });
      const admin = new AdminService({ env, boards, taxonomy, links });
      const workflowSvc = new DesignWorkflowService({ links, env, rootDir: dataRoot });

      const created = await createBlankDesignInLibrary({ title: "Lock Guard Design", archetype: "ui" }, { env, links });
      const ref = `${created.key}/${created.slug}`;
      const dir = created.directory;

      // A-P0-4a: Open blocking decision blocks saveVersionNode({ approved: true }) and updateMeta({ lifecycleState: "approved" })
      await addDecision(
        dir,
        created.slug,
        {
          id: "d-block1",
          title: "Choose auth mode",
          blocking: true,
          options: [{ id: "oauth", label: "OAuth", recommended: true }],
          status: "open",
          createdAt: "2026-12-30T00:00:00.000Z",
        },
        "2026-12-30T00:00:00.000Z",
        created.key,
        env,
      );
      await expect(saveVersionNode(dir, { approved: true, env, designKey: created.key, slug: created.slug })).rejects.toThrow("BLOCKING_DECISIONS_OPEN");
      await expect(workflowSvc.updateMeta({ key: created.key, slug: created.slug, lifecycleState: "approved" })).rejects.toThrow("BLOCKING_DECISIONS_OPEN");

      // Resolve blocking decision -> AC-G4 direct approval succeeds and concurrent calls produce only 1 approved version/baseline (zero TOCTOU).
      await resolveDecision(dir, created.slug, { decisionId: "d-block1", chosenOptionId: "oauth" }, "2026-12-30T00:01:00.000Z", created.key, env);
      const [r1, r2] = await Promise.all([
        workflowSvc.updateMeta({ key: created.key, slug: created.slug, lifecycleState: "approved" }),
        workflowSvc.updateMeta({ key: created.key, slug: created.slug, lifecycleState: "approved" }),
      ]);
      expect(r1.lifecycleState).toBe("approved");
      expect(r2.lifecycleState).toBe("approved");
      const wfApproved = await readWorkflowFromDir(dir);
      expect(wfApproved.baselines).toHaveLength(1);
      expect((wfApproved.versions ?? []).filter(v => v.approved)).toHaveLength(1);

      // A-P0-4b: NO_ARTBOARDS blocks saveVersionNode({ approved: true })
      const emptyDesign = await createBlankDesignInLibrary({ title: "No Boards", archetype: "ui" }, { env, links });
      await writeFile(path.join(emptyDesign.directory, "design.json"), JSON.stringify({ version: 1, title: "No Boards", kind: "prototype", artboards: [] }), "utf8");
      await expect(saveVersionNode(emptyDesign.directory, { approved: true, env })).rejects.toThrow("NO_ARTBOARDS");

      // A-P0-1a: Agent cannot set_primary_version, fork_version, or switch_version on an approved design!
      await expect(setPrimaryVersionNode(dir, "v1", { createdBy: "agent", env })).rejects.toThrow("FORBIDDEN_AGENT_ACTION");
      await expect(admin.mutateDesign({ op: "set_primary_version", designId: ref, versionId: "v1" })).rejects.toThrow("FORBIDDEN_AGENT_ACTION");
      await expect(admin.mutateDesign({ op: "fork_version", designId: ref, branch: "agent-bypass" })).rejects.toThrow("FORBIDDEN_AGENT_ACTION");
      await expect(admin.mutateDesign({ op: "switch_version", designId: ref, versionId: "v1" })).rejects.toThrow("FORBIDDEN_AGENT_ACTION");

      // A-P0-1b: User fork/switch from approved -> drafting records stateHistory in workflow.json (sole SSOT, zero DB workflow_state mirroring)
      const userSwitched = await switchVersionNode(dir, "v1", { createdBy: "user", env, designKey: created.key, slug: created.slug });
      expect(userSwitched.workflow.state).toBe("drafting");
      expect(userSwitched.workflow.stateHistory?.at(-1)).toMatchObject({ from: "approved", to: "drafting", actor: "user" });
      expect((await readWorkflowFromDir(dir)).state).toBe("drafting");
      const dbAfterSwitch = openUnifiedDb(dataRoot, env);
      const colsAfterSwitch = (dbAfterSwitch.prepare("PRAGMA table_info(design_records)").all() as Array<{ name: string }>).map(c => c.name);
      expect(colsAfterSwitch).not.toContain("workflow_state");

      // Approve again, then user fork -> drafting also updates workflow.json stateHistory without mirroring to DB!
      await workflowSvc.updateMeta({ key: created.key, slug: created.slug, lifecycleState: "approved" });
      const userForked = await forkVersionNode(dir, { branch: "user-alt", createdBy: "user", env, designKey: created.key, slug: created.slug });
      expect(userForked.workflow.state).toBe("drafting");
      expect(userForked.workflow.stateHistory?.at(-1)).toMatchObject({ from: "approved", to: "drafting", actor: "user" });
      expect((await readWorkflowFromDir(dir)).state).toBe("drafting");

      // A-P0-1c: Agent is also blocked on userLockedState === true (even when drafting!)
      await workflowSvc.updateMeta({ key: created.key, slug: created.slug, lifecycleState: "drafting" });
      expect((await readWorkflowFromDir(dir)).userLockedState).toBe(true);
      await expect(admin.mutateDesign({ op: "fork_version", designId: ref, branch: "locked-bypass" })).rejects.toThrow("FORBIDDEN_AGENT_ACTION");
      await expect(admin.mutateDesign({ op: "switch_version", designId: ref, versionId: "v1" })).rejects.toThrow("FORBIDDEN_AGENT_ACTION");
    } finally {
      if (prevHome === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = prevHome;
    }
  });

  it("Blue-Team A-P0-2: blocks symlinked snapshot/parent dirs & symlink checkout targets, and rolls back failed checkout atomically", async () => {
    const { home, dataRoot, env } = await makeIsolatedEnv("pn-blue-p0-2-");
    const prevHome = process.env.PASEO_HOME;
    process.env.PASEO_HOME = home;
    try {
      const links = new LinkStore({ file: path.join(dataRoot, "links.json"), env });
      const created = await createBlankDesignInLibrary({ title: "Symlink Shield", archetype: "ui" }, { env, links });
      const dir = created.directory;

      // Outside target directory for symlink escape attempts
      const outsideDir = path.join(home, "outside-secret");
      await mkdir(path.join(outsideDir, "v1"), { recursive: true });
      await writeFile(path.join(outsideDir, "v1", "design.json"), JSON.stringify({ version: 1, title: "Pwned", kind: "prototype", artboards: [{ id: "a", title: "A", file: "a.html", width: 1440 }] }), "utf8");
      await writeFile(path.join(outsideDir, "v1", "a.html"), "<h1>SECRET</h1>", "utf8");
      await mkdir(path.join(outsideDir, "r-20260101-000000-abcd"), { recursive: true });

      // 1. Replace `baselines/` and `revisions/` with symlinks to outsideDir -> all resolvers must reject!
      await symlink(outsideDir, path.join(dir, "baselines"));
      await symlink(outsideDir, path.join(dir, "revisions"));
      expect(await resolveSafeSubdir(dir, "baselines", "v1")).toBeNull();
      expect(await resolveRevisionSnapshotDir(dir, "r-20260101-000000-abcd")).toBeNull();
      await expect(
        restoreDesignSnapshot({ key: created.key, slug: created.slug, version: "v1.0", targetDir: dir }, { env }),
      ).rejects.toThrow();

      // Also verify symlinked `versions/` parent is rejected by resolveVersionSnapshotDir
      const dir2 = (await createBlankDesignInLibrary({ title: "Symlink Versions", archetype: "ui" }, { env, links })).directory;
      await rm(path.join(dir2, "versions"), { recursive: true, force: true });
      await symlink(outsideDir, path.join(dir2, "versions"));
      expect(await resolveVersionSnapshotDir(dir2, "versions/v1")).toBeNull();
      expect(await resolveVersionSnapshotDir(dir2, "v1")).toBeNull();

      // 2. checkoutSnapshotToWorkingDir refuses writing through a symlink in working directory!
      const dir3 = (await createBlankDesignInLibrary({ title: "Checkout Symlink", archetype: "ui" }, { env, links })).directory;
      const outsideFile = path.join(home, "outside-victim.html");
      await writeFile(outsideFile, "ORIGINAL_OUTSIDE_CONTENT", "utf8");
      await writeFile(path.join(dir3, "board-1.html"), "<!doctype html><h1>V2</h1>", "utf8");
      await saveVersionNode(dir3, { label: "v2", env });
      await rm(path.join(dir3, "board-1.html"));
      await symlink(outsideFile, path.join(dir3, "board-1.html"));
      await expect(switchVersionNode(dir3, "v1", { env })).rejects.toThrow(/symlink/i);
      expect(await readFile(outsideFile, "utf8")).toBe("ORIGINAL_OUTSIDE_CONTENT");

      // 3. Rollback on mid-checkout failure: create a conflicting directory at a target file path in v2!
      const dir4 = (await createBlankDesignInLibrary({ title: "Checkout Rollback", archetype: "ui" }, { env, links })).directory;
      await writeFile(path.join(dir4, "extra.html"), "<!doctype html><p>EXTRA</p>", "utf8");
      await saveVersionNode(dir4, { label: "v2-extra", env });
      // Switch back to v1 (clean), then put a directory named `extra.html` in working dir so checkout to v2 fails validation without corrupting board-1.html
      await switchVersionNode(dir4, "v1", { env });
      const origBoard = await readFile(path.join(dir4, "board-1.html"), "utf8");
      await mkdir(path.join(dir4, "extra.html"), { recursive: true });
      await expect(switchVersionNode(dir4, "v2", { env })).rejects.toThrow(/directory/i);
      expect(await readFile(path.join(dir4, "board-1.html"), "utf8")).toBe(origBoard);
    } finally {
      if (prevHome === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = prevHome;
    }
  });

  it("Blue-Team A-P0-3: reopenDecision locks implementing state and reconciler convergeRemainingOpen skips human-reopened open decisions", async () => {
    const { home, dataRoot, env } = await makeIsolatedEnv("pn-blue-p0-3-");
    const prevHome = process.env.PASEO_HOME;
    process.env.PASEO_HOME = home;
    try {
      const links = new LinkStore({ file: path.join(dataRoot, "links.json"), env });
      const created = await createBlankDesignInLibrary({ title: "Reopen Shield", archetype: "ui" }, { env, links });
      const dir = created.directory;

      await addDecision(
        dir,
        created.slug,
        {
          id: "d-reopen1",
          title: "Payment provider",
          blocking: false,
          options: [{ id: "stripe", label: "Stripe", recommended: true }],
          status: "open",
          createdAt: "2026-12-30T00:00:00.000Z",
        },
        "2026-12-30T00:00:00.000Z",
        created.key,
        env,
      );
      await addDecision(
        dir,
        created.slug,
        {
          id: "d-auto1",
          title: "Auto settle ok",
          blocking: false,
          options: [{ id: "yes", label: "Yes", recommended: true }],
          status: "open",
          createdAt: "2026-12-30T00:00:00.000Z",
        },
        "2026-12-30T00:00:00.000Z",
        created.key,
        env,
      );
      await resolveDecision(dir, created.slug, { decisionId: "d-reopen1", chosenOptionId: "stripe" }, "2026-12-30T00:01:00.000Z", created.key, env);
      await saveVersionNode(dir, { approved: true, env, designKey: created.key, slug: created.slug });

      // Reopen while in `approved` -> MUST set userLockedState = true AND mark decision.actor = "user"
      const reopened = await reopenDecision(dir, created.slug, "d-reopen1", "2026-12-30T00:03:00.000Z", created.key, env);
      expect(reopened.workflow.userLockedState).toBe(true);
      expect(reopened.decision).toMatchObject({ status: "open", actor: "user" });

      // Even with `force: true` on a reconciler delivery, convergeRemainingOpen MUST skip human-reopened `d-reopen1` while settling `d-auto1`!
      const delivered = await reconcileDesignWorkflow(
        dir,
        created.slug,
        {
          actor: "reconciler",
          reason: "Task done",
          delivery: { summary: "Task done" },
          convergeRemainingOpen: true,
          force: true,
        },
        "2026-12-30T00:04:00.000Z",
        created.key,
        env,
      );
      expect(delivered.settledDecisionIds).toEqual(["d-auto1"]);
      expect(delivered.workflow.decisions.find(d => d.id === "d-reopen1")?.status).toBe("open");
      expect(delivered.workflow.decisions.find(d => d.id === "d-auto1")?.status).toBe("resolved");
    } finally {
      if (prevHome === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = prevHome;
    }
  });

  it("Blue-Team B-P0-1 (server): blocks all 2D canvas/comment/version writes on archived designs while allowing unarchive", async () => {
    const { home, dataRoot, env } = await makeIsolatedEnv("pn-blue-bp0-1-");
    const prevHome = process.env.PASEO_HOME;
    process.env.PASEO_HOME = home;
    try {
      const links = new LinkStore({ file: path.join(dataRoot, "links.json"), env });
      const workflowSvc = new DesignWorkflowService({ links, env, rootDir: dataRoot });
      const created = await createBlankDesignInLibrary({ title: "Archive Lock", archetype: "ui" }, { env, links });

      const handlers = new Map<string, (input: unknown, ctx: unknown) => Promise<unknown>>();
      const server = {
        handle: (contract: { name: string }, fn: (input: unknown, ctx: unknown) => Promise<unknown>) => {
          handlers.set(contract.name, fn);
        },
      };
      registerHandlers(server as never, () => 1_700_000_000_000, { links, env });
      const wsId = `pn:key:${created.key}`;

      // Archive the design
      await workflowSvc.updateMeta({ key: created.key, slug: created.slug, archived: true });

      const anchor = {
        artboardId: "board-1",
        path: "body > h1",
        tag: "h1",
        text: "Archive Lock",
        html: "<h1>Archive Lock</h1>",
        rect: { x: 0, y: 0, width: 100, height: 24 },
      };

      // Every write RPC must fail with DESIGN_ARCHIVED
      await expect(handlers.get(editText.name)!({ workspaceId: wsId, slug: created.slug, artboardId: "board-1", target: { path: [0], index: 0 }, before: "a", after: "b", expected: "x" }, { paseo: {} })).rejects.toThrow("DESIGN_ARCHIVED");
      await expect(handlers.get(moveElement.name)!({ workspaceId: wsId, slug: created.slug, artboardId: "board-1", dcId: "x", style: { left: "10px" }, expected: "x" }, { paseo: {} })).rejects.toThrow("DESIGN_ARCHIVED");
      await expect(handlers.get(moveArtboard.name)!({ workspaceId: wsId, slug: created.slug, artboardId: "board-1", position: { x: 10, y: 20 } }, { paseo: {} })).rejects.toThrow("DESIGN_ARCHIVED");
      await expect(handlers.get(addManualArtboard.name)!({ workspaceId: wsId, slug: created.slug, title: "Blocked Board" }, { paseo: {} })).rejects.toThrow("DESIGN_ARCHIVED");
      await expect(handlers.get(addComment.name)!({ workspaceId: wsId, slug: created.slug, body: "hi", anchor }, { paseo: {} })).rejects.toThrow("DESIGN_ARCHIVED");
      await expect(handlers.get(updateComment.name)!({ workspaceId: wsId, slug: created.slug, id: "c-1234", body: "hi" }, { paseo: {} })).rejects.toThrow("DESIGN_ARCHIVED");
      await expect(handlers.get(deleteComment.name)!({ workspaceId: wsId, slug: created.slug, id: "c-1234" }, { paseo: {} })).rejects.toThrow("DESIGN_ARCHIVED");
      await expect(handlers.get(saveTweaks.name)!({ workspaceId: wsId, slug: created.slug, values: {} }, { paseo: {} })).rejects.toThrow("DESIGN_ARCHIVED");
      await expect(handlers.get(saveDesignVersion.name)!({ workspaceId: wsId, slug: created.slug, label: "v2" }, { paseo: {} })).rejects.toThrow("DESIGN_ARCHIVED");
      await expect(handlers.get(forkDesignVersion.name)!({ workspaceId: wsId, slug: created.slug, branch: "alt" }, { paseo: {} })).rejects.toThrow("DESIGN_ARCHIVED");
      await expect(handlers.get(switchDesignVersion.name)!({ workspaceId: wsId, slug: created.slug, versionId: "v1" }, { paseo: {} })).rejects.toThrow("DESIGN_ARCHIVED");
      await expect(handlers.get(setPrimaryDesignVersion.name)!({ workspaceId: wsId, slug: created.slug, versionId: "v1" }, { paseo: {} })).rejects.toThrow("DESIGN_ARCHIVED");

      // Unarchiving works and unlocks writes cleanly
      await workflowSvc.updateMeta({ key: created.key, slug: created.slug, archived: false });
      const added = await handlers.get(addManualArtboard.name)!({ workspaceId: wsId, slug: created.slug, title: "Unlocked Board" }, { paseo: {} }) as { artboard: { id: string } };
      expect(added.artboard.id).toBe("unlocked-board");
    } finally {
      if (prevHome === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = prevHome;
    }
  });

  it("Blue-Team A-P1-1, A-P1-2, A-P1-3, A-P1-4, A-P1-6, A-P1-8 & A-P2-1/2 regressions", async () => {
    const { home, dataRoot, env } = await makeIsolatedEnv("pn-blue-p12-");
    const prevHome = process.env.PASEO_HOME;
    process.env.PASEO_HOME = home;
    try {
      const boards = new BoardStore(path.join(dataRoot, "boards"));
      const taxonomy = new TaxonomyStore(dataRoot);
      const links = new LinkStore({ file: path.join(dataRoot, "links.json"), env });
      const admin = new AdminService({ env, boards, taxonomy, links });
      const workflowSvc = new DesignWorkflowService({ links, env, rootDir: dataRoot });

      // A-P2-1: MCP schema manifest exposes all 4 version-tree ops on design_mutate
      const manifest = getAdminSchemaManifest();
      const mutateTool = manifest.agentTools.find(t => t.name === "design_mutate");
      const schemaStr = JSON.stringify(mutateTool?.inputJsonSchema ?? {});
      expect(schemaStr).toContain("save_version");
      expect(schemaStr).toContain("fork_version");
      expect(schemaStr).toContain("switch_version");
      expect(schemaStr).toContain("set_primary_version");

      // A-P1-1: Reserved "working" rejected as explicit id and sanitized as branch slug
      const d1 = await createBlankDesignInLibrary({ title: "Reserved Test", archetype: "ui" }, { env, links });
      await expect(saveVersionNode(d1.directory, { id: "working", env })).rejects.toThrow(/VALIDATION_ERROR/);
      await expect(saveVersionNode(d1.directory, { id: "versions", env })).rejects.toThrow(/VALIDATION_ERROR/);
      const workingFork = await forkVersionNode(d1.directory, { branch: "working", env });
      expect(workingFork.versionNode.branch).toBe("branch-working");
      expect(workingFork.versionNode.id).toBe("branch-working");

      // A-P1-6: 200-node limit checked BEFORE creating snapshot directory + orphan rollback on writeWorkflowSafe failure
      const wfPath = path.join(d1.directory, "workflow.json");
      const wf200 = JSON.parse(await readFile(wfPath, "utf8"));
      wf200.versions = Array.from({ length: 200 }, (_, i) => ({
        id: `v${i + 1}`,
        label: `v${i + 1}`,
        parentId: i === 0 ? null : `v${i}`,
        branch: "main",
        snapshotRef: "versions/v1",
        fingerprint: "1234567890ab",
        approved: false,
        createdAt: "2026-12-30T00:00:00.000Z",
        createdBy: "user",
      }));
      wf200.currentVersionId = "v200";
      await writeFile(wfPath, JSON.stringify(wf200, null, 2), "utf8");
      const beforeVersionsDir = await readdir(path.join(d1.directory, "versions"));
      await expect(saveVersionNode(d1.directory, { env })).rejects.toThrow("VERSION_LIMIT_EXCEEDED");
      await expect(forkVersionNode(d1.directory, { branch: "overflow", env })).rejects.toThrow("VERSION_LIMIT_EXCEEDED");
      expect(await readdir(path.join(d1.directory, "versions"))).toEqual(beforeVersionsDir);

      // Orphan cleanup when writeWorkflowSafe fails (e.g. unwritable workflow.json replaced by a directory)
      const dOrphan = await createBlankDesignInLibrary({ title: "Orphan Rollback", archetype: "ui" }, { env, links });
      const beforeOrphan = await readdir(path.join(dOrphan.directory, "versions"));
      // Replace workflow.json with a directory so atomicWriteJson rename fails cleanly
      await rm(path.join(dOrphan.directory, "workflow.json"), { force: true });
      await mkdir(path.join(dOrphan.directory, "workflow.json"), { recursive: true });
      try {
        await expect(saveVersionNode(dOrphan.directory, { label: "fail-write", env })).rejects.toThrow();
        expect(await readdir(path.join(dOrphan.directory, "versions"))).toEqual(beforeOrphan);
      } finally {
        await rm(path.join(dOrphan.directory, "workflow.json"), { recursive: true, force: true });
      }

      // A-P1-4a: createLibraryDesign & importDesign both upsert SQLite design_records (zero doctor orphan drift, no workflow_state mirror)
      const libCreated = await createLibraryDesign("ws-sync1234", "Lib Sync", env);
      expect((await readDesignMeta(env))[`${libCreated.key}/${libCreated.slug}`]).toMatchObject({ archived: false });

      const handlers = new Map<string, (input: unknown, ctx: unknown) => Promise<unknown>>();
      const server = {
        handle: (contract: { name: string }, fn: (input: unknown, ctx: unknown) => Promise<unknown>) => {
          handlers.set(contract.name, fn);
        },
      };
      registerHandlers(server as never, () => 1_700_000_000_000, { links, env });
      const exported = (await handlers.get(exportDesign.name)!({ workspaceId: `pn:key:${libCreated.key}`, slug: libCreated.slug }, { paseo: {} })) as { base64: string };
      const imported = (await handlers.get(importDesign.name)!({ workspaceId: `pn:key:${libCreated.key}`, base64: exported.base64 }, { paseo: {} })) as { slug: string };
      expect((await readDesignMeta(env))[`${libCreated.key}/${imported.slug}`]).toMatchObject({ archived: false });

      // A-P1-3: `notes design create` without --project/--task triggers AC-G2 Space auto-binding
      const pool = (await admin.mutateProject({ action: "create", name: "CLI Pool", color: "green", repoIds: [] })) as { project: { id: string } };
      const poolId = pool.project.id;
      const wsCli = "wks_cli_autobind";
      await links.setSpaceProject(wsCli, poolId);
      const cliDoingTask = await admin.mutateTask({ action: "create", title: "CLI Active Task", status: "doing", projectId: poolId, bindCurrentSpace: true }, { workspaceId: wsCli });
      const outChunks: string[] = [];
      const exitCode = await runCli(["design", "create", "--slug", "cli-auto-1", "--title", "CLI Auto", "--json"], {
        store: boards,
        loadProjects: async () => [],
        env: { ...env, PASEO_WORKSPACE_ID: wsCli },
        stdout: (s) => { outChunks.push(s); },
        readStdin: async () => "",
        cwd: home,
      });
      expect(exitCode).toBe(0);
      const cliCreated = JSON.parse(outChunks.join("")) as { links: { projectId: string | null; taskIds: string[] } };
      expect(cliCreated.links.projectId).toBe(poolId);
      expect(cliCreated.links.taskIds).toEqual([cliDoingTask.task!.id]);

      // A-P1-2: entity_links(design_project) is sole SSOT; updateMeta normalizes INBOX_PROJECT_ID -> null without writing design_records.pool_id
      const inboxCleared = await workflowSvc.updateMeta({ key: libCreated.key, slug: libCreated.slug, poolId: INBOX_PROJECT_ID });
      expect(inboxCleared.poolId).toBeNull();
      expect((await links.snapshotIndex()).projectByDesign.get(`${libCreated.key}/${libCreated.slug}`)).toBeUndefined();

      const pool2 = (await admin.mutateProject({ action: "create", name: "CLI Pool 2", color: "blue", repoIds: [] })) as { project: { id: string } };
      const pool2Id = pool2.project.id;
      const dSync = await createBlankDesignInLibrary({ title: "Pool Sync Design", archetype: "ui" }, { env, links });
      const dSyncRef = `${dSync.key}/${dSync.slug}`;
      const linkedTask = await admin.mutateTask({
        action: "create",
        title: "Pool Sync Task",
        projectId: poolId,
        linkDesignIds: [dSyncRef],
      });
      expect((await links.snapshotIndex()).projectByDesign.get(dSyncRef)).toBe(poolId);

      // Moving task to pool2 updates entity_links(design_project) atomically; design_records has zero retired columns!
      await admin.mutateTask({ action: "update", id: linkedTask.task!.id, projectId: pool2Id });
      expect((await links.snapshotIndex()).projectByDesign.get(dSyncRef)).toBe(pool2Id);
      const syncCols = (openUnifiedDb(dataRoot, env).prepare("PRAGMA table_info(design_records)").all() as Array<{ name: string }>).map(c => c.name);
      expect(syncCols).not.toContain("pool_id");
      expect(syncCols).not.toContain("note_id");
      expect(syncCols).not.toContain("workflow_state");

      // SpaceBindingService sync_space_to_task aligns entity_links(design_project)!
      const dSpaceSync = await createBlankDesignInLibrary({ title: "Space Sync Design", archetype: "ui" }, { env, links });
      const dSpaceRef = `${dSpaceSync.key}/${dSpaceSync.slug}`;
      await links.bindDesignToSpace(dSpaceRef, "wks_space_sync_pool");
      await admin.mutateLink({ action: "sync_space_to_task", workspaceId: "wks_space_sync_pool", taskId: linkedTask.task!.id });
      expect((await links.snapshotIndex()).projectByDesign.get(dSpaceRef)).toBe(pool2Id);

      // SpaceBindingService unlink removes entity_links(design_project) cleanly!
      await admin.mutateLink({ action: "unlink", relation: "design_project", fromType: "design", fromId: dSpaceRef });
      expect((await links.snapshotIndex()).projectByDesign.get(dSpaceRef)).toBeUndefined();

      // A-P1-4b + Pillar C + v0.26 FTS5 parity: runDataDoctor catches all SSOT & schema drift classes cleanly (12/12 pass when clean)
      const cleanDoctor = runDataDoctor(env);
      expect(cleanDoctor.passed).toBe(true);
      expect(cleanDoctor.summary).toEqual({ pass: 12, warn: 0, fail: 0 });

      const db = openUnifiedDb(dataRoot, env);
      // 1) Invalid disk workflow.json schema (SSOT check)
      const badWfPath = path.join(designLibraryRoot(env), libCreated.key, libCreated.slug, "workflow.json");
      await writeFile(badWfPath, JSON.stringify({ version: 1, state: "bogus_state" }), "utf8");
      // 2) Invalid entity_links(design_project) referencing deleted project pool
      db.prepare("INSERT INTO entity_links (id, relation, from_type, from_id, to_type, to_id, created_at, updated_at) VALUES (?, 'design_project', 'design', ?, 'project', 'pool:missing-proj', ?, ?)").run(`design_project:${libCreated.key}/${imported.slug}->pool:missing-proj`, `${libCreated.key}/${imported.slug}`, "2026-12-30T00:00:00.000Z", "2026-12-30T00:00:00.000Z");
      // 3) dangling entity_links(to_type="project")
      db.prepare("INSERT INTO entity_links (id, relation, from_type, from_id, to_type, to_id, created_at, updated_at) VALUES (?, 'space_project', 'space', 'wks_ghost', 'project', 'pool:deleted', ?, ?)").run("space_project:wks_ghost->pool:deleted", "2026-12-30T00:00:00.000Z", "2026-12-30T00:00:00.000Z");
      // 4) dangling tasks.pool_id
      db.prepare("UPDATE tasks SET pool_id = 'pool:deleted-task-pool' WHERE id = ?").run(cliDoingTask.task!.id);

      const driftDoctor = runDataDoctor(env);
      expect(driftDoctor.passed).toBe(false);
      expect(driftDoctor.checks.find(c => c.id === "design-state-consistency")?.status).toBe("fail");
      expect(driftDoctor.checks.find(c => c.id === "design-pool-consistency")?.status).toBe("fail");
      expect(driftDoctor.checks.find(c => c.id === "entity-links-integrity")?.status).toBe("fail");
      expect(driftDoctor.checks.find(c => c.id === "task-pool-integrity")?.status).toBe("fail");

      // A-P1-8a: legacy 9 aliases are retired (`createDesignTools()` returns []) and modern `design_mutate(op="add_reference")` blocks sensitive paths & symlinks
      expect(createDesignTools()).toEqual([]);
      const secretEnvPath = path.join(home, ".env.png");
      await writeFile(secretEnvPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0, 0, 0, 0, 0]));
      await expect(
        admin.mutateDesign({ op: "add_reference", designId: `${d1.key}/${d1.slug}`, title: "Secret", source: secretEnvPath }),
      ).rejects.toThrow();
      const sshDir = path.join(home, ".ssh");
      await mkdir(sshDir, { recursive: true });
      const sshTarget = path.join(sshDir, "id_rsa");
      await writeFile(sshTarget, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0, 0, 0, 0, 0]));
      const symlinkImg = path.join(home, "innocent.png");
      await symlink(sshTarget, symlinkImg);
      await expect(
        admin.mutateDesign({ op: "add_reference", designId: `${d1.key}/${d1.slug}`, title: "Symlink Secret", source: symlinkImg }),
      ).rejects.toThrow();

      // A-P1-8b: Human-authored task body protected from silent agent overwrite (unless force=true or empty body)
      const humanTask = await boards.write(
        {
          projectId: INBOX_PROJECT_ID,
          requestId: "human-body-1",
          operation: {
            type: "create",
            fields: { kind: "task", title: "Human Spec", body: "用户亲手写的正文", status: "todo", priority: "normal", pinned: false, lastActor: "user" },
          },
        },
        { deriveUserLocks: true },
      );
      await expect(
        admin.mutateTask({ action: "update", id: humanTask.itemId, body: "Agent wiped it" }, { agentId: "agt_worker" }),
      ).rejects.toThrow("FORBIDDEN_AGENT_ACTION");
      // Direct low-level BoardStore write by agent without force also preserves human body
      const directAgent = await boards.write({
        projectId: INBOX_PROJECT_ID,
        requestId: "direct-agent-body-1",
        operation: { type: "update", id: humanTask.itemId, expectedRevision: 1, fields: { body: "Direct wipe", lastActor: "agent" } },
      });
      expect(directAgent.item?.body).toBe("用户亲手写的正文");
      // Agent CAN overwrite when force=true
      await admin.mutateTask({ action: "update", id: humanTask.itemId, body: "Forced update", force: true }, { agentId: "agt_worker" });
      expect((await boards.getItem(humanTask.itemId))?.item.body).toBe("Forced update");
      // Agent CAN fill an initially empty body without force
      const emptyBodyTask = await boards.write({
        projectId: INBOX_PROJECT_ID,
        requestId: "empty-body-1",
        operation: { type: "create", fields: { kind: "task", title: "Empty Body", body: "", status: "todo", priority: "normal", pinned: false, lastActor: "user" } },
      });
      await admin.mutateTask({ action: "update", id: emptyBodyTask.itemId, body: "Filled initial spec" }, { agentId: "agt_worker" });
      expect((await boards.getItem(emptyBodyTask.itemId))?.item.body).toBe("Filled initial spec");

      // A-P2-2a: Detached HEAD stash in a linked worktree is detected!
      const gitRepo = path.join(home, "repo-detached");
      const gitEnv = {
        ...process.env,
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "test@example.com",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "test@example.com",
        GIT_TERMINAL_PROMPT: "0",
      };
      await mkdir(gitRepo, { recursive: true });
      await execFileAsync("git", ["init", "--initial-branch=main"], { cwd: gitRepo, env: gitEnv });
      await writeFile(path.join(gitRepo, "a.txt"), "v1\n", "utf8");
      await execFileAsync("git", ["add", "a.txt"], { cwd: gitRepo, env: gitEnv });
      await execFileAsync("git", ["commit", "-m", "init"], { cwd: gitRepo, env: gitEnv });
      const detachedWt = path.join(home, "wt-detached");
      await execFileAsync("git", ["worktree", "add", "--detach", detachedWt, "HEAD"], { cwd: gitRepo, env: gitEnv });
      await writeFile(path.join(detachedWt, "a.txt"), "v2-stashed\n", "utf8");
      await execFileAsync("git", ["stash", "push", "-m", "detached-wip"], { cwd: detachedWt, env: gitEnv });
      const detachedCheck = await checkGitWorkspaceClean(detachedWt, { bypassCache: true });
      expect(detachedCheck.isLinkedWorktree).toBe(true);
      expect(detachedCheck.clean).toBe(false);
      expect(detachedCheck.stashCount).toBe(1);

      // A-P2-2b: ActiveAgentsGuard fails closed when agents.ref(id).get() throws!
      const guard = new ActiveAgentsGuard();
      const verdict = await guard.evaluate({
        workspaceId: "wks_guard_test",
        bound: false,
        paseo: {
          agents: {
            list: async () => ({ entries: [] }),
            ref: () => ({
              get: async () => { throw new Error("RPC connection refused"); },
            }),
          },
        },
        candidateAgentIds: ["agt_err_get"],
        checkActiveTurns: true,
        checkGit: async cwd => ({ isGitRepo: false, isLinkedWorktree: false, clean: true, cwd, branch: null, dirtyFiles: [], untrackedFiles: [], unpushedCommits: [], compareRef: null, stashCount: 0, stashes: [], reasons: [] }),
        config: createRuntimeConfig(env),
        blockOnPendingReviewDesigns: false,
        cwd: null,
        resolvedCwd: null,
        git: null,
        activeTurnAgents: [],
      });
      expect(verdict.allowed).toBe(false);
      expect(verdict.warnings.some(w => w.code === "active_agent_probe_failed")).toBe(true);
    } finally {
      if (prevHome === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = prevHome;
    }
  });

  it("Round-2 P1-1: human task body stays protected even after intermediate agent transition overwrites lastActor", async () => {
    const { home, dataRoot, env } = await makeIsolatedEnv("pn-r2-p1-1-");
    const prevHome = process.env.PASEO_HOME;
    process.env.PASEO_HOME = home;
    try {
      const boards = new BoardStore(path.join(dataRoot, "boards"));
      const taxonomy = new TaxonomyStore(dataRoot);
      const links = new LinkStore({ file: path.join(dataRoot, "links.json"), env });
      const admin = new AdminService({ env, boards, taxonomy, links });

      const created = await boards.write(
        {
          projectId: INBOX_PROJECT_ID,
          requestId: "r2-p1-1-create",
          operation: {
            type: "create",
            fields: { kind: "task", title: "Human authored task", body: "Important human spec", status: "todo", priority: "normal", pinned: false },
          },
        },
        { deriveUserLocks: true },
      );
      const taskId = created.itemId;
      expect(created.item?.lockedFields).toContain("body");

      // Step 1: Agent performs a normal transition (which updates lastActor -> "agent").
      await admin.mutateTask(
        { action: "transition", id: taskId, status: "doing", autoSummary: "Started work" },
        { agentId: "agt_r2_worker" },
      );
      // Step 2: Agent attempts silent body overwrite without force=true -> MUST fail.
      await expect(
        admin.mutateTask({ action: "update", id: taskId, body: "Agent wiped body" }, { agentId: "agt_r2_worker" }),
      ).rejects.toThrow(/FORBIDDEN_AGENT_ACTION|user-authored/i);

      const after = (await boards.getItem(taskId))!.item;
      expect(after.body).toBe("Important human spec");
      expect(after.status).toBe("doing");

      // Round-3 P1-1: Human `pm_task(create)` (no agentId) also locks non-empty body across intermediate agent transitions
      const humanAdminCreated = await admin.mutateTask(
        { action: "create", title: "CLI human task", body: "CLI human body", status: "todo" },
        {},
      ) as { task: { id: string; lockedFields?: string[] } };
      expect(humanAdminCreated.task.lockedFields).toContain("body");
      await admin.mutateTask(
        { action: "transition", id: humanAdminCreated.task.id, status: "doing", autoSummary: "Picked up" },
        { agentId: "agt_r3_worker" },
      );
      await expect(
        admin.mutateTask({ action: "update", id: humanAdminCreated.task.id, body: "Overwritten" }, { agentId: "agt_r3_worker" }),
      ).rejects.toThrow(/FORBIDDEN_AGENT_ACTION/);
    } finally {
      if (prevHome === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = prevHome;
    }
  });

  it("Round-2 P1-2: blocks agent fork_version and switch_version on implementing and delivered designs", async () => {
    const { home, dataRoot, env } = await makeIsolatedEnv("pn-r2-p1-2-");
    const prevHome = process.env.PASEO_HOME;
    process.env.PASEO_HOME = home;
    try {
      const links = new LinkStore({ file: path.join(dataRoot, "links.json"), env });
      const created = await createBlankDesignInLibrary(
        { title: "Locked Delivery", archetype: "ui" },
        { env, links },
      );
      const v1 = await saveVersionNode(created.directory, {
        label: "v1",
        createdBy: "user",
        env,
        designKey: created.key,
        slug: created.slug,
        upsertDbState: true,
      });
      await saveVersionNode(created.directory, {
        label: "v2",
        approved: true,
        createdBy: "user",
        env,
        designKey: created.key,
        slug: created.slug,
        upsertDbState: true,
      });

      for (const lockedState of ["implementing", "delivered"] as const) {
        const wfPath = path.join(created.directory, "workflow.json");
        const wf = JSON.parse(await readFile(wfPath, "utf8"));
        wf.state = lockedState;
        wf.userLockedState = false;
        await writeFile(wfPath, JSON.stringify(wf, null, 2));

        await expect(
          forkVersionNode(created.directory, { branch: "alt-hijack", createdBy: "agent", env }),
        ).rejects.toThrow(/FORBIDDEN_AGENT_ACTION/);
        await expect(
          switchVersionNode(created.directory, v1.versionNode.id, { createdBy: "agent", env }),
        ).rejects.toThrow(/FORBIDDEN_AGENT_ACTION/);
      }
    } finally {
      if (prevHome === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = prevHome;
    }
  });

  it("Round-2 P1-3: ActiveAgentsGuard catches running candidate agents even when workspaceId is empty or mismatched", async () => {
    const { env } = await makeIsolatedEnv("pn-r2-p1-3-");
    const guard = new ActiveAgentsGuard();
    const verdict = await guard.evaluate({
      workspaceId: "",
      bound: false,
      paseo: {
        agents: {
          list: async () => ({
            entries: [{ agent: { id: "ag-live", workspaceId: "ws-other", status: "running", archivedAt: null, title: "Busy" } }],
          }),
          ref: () => null,
        },
      },
      candidateAgentIds: ["ag-live"],
      checkActiveTurns: true,
      checkGit: async cwd => ({
        isGitRepo: false, isLinkedWorktree: false, clean: true, cwd,
        branch: null, dirtyFiles: [], untrackedFiles: [], unpushedCommits: [],
        compareRef: null, stashCount: 0, stashes: [], reasons: [],
      }),
      config: createRuntimeConfig(env),
      blockOnPendingReviewDesigns: false,
      cwd: null,
      resolvedCwd: null,
      git: null,
      activeTurnAgents: [],
    });
    expect(verdict.allowed).toBe(false);
    expect(verdict.warnings.some(w => w.code === "active_agents")).toBe(true);
  });

  it("Round-2 P1-4 + P1-5 + P2-1: archived blocks admin mutateDesign, runDesignGate(attachReport), syncRevisionToDev; env isolated; pm_link(__inbox__) cleans pool link", async () => {
    const { home, dataRoot, env } = await makeIsolatedEnv("pn-r2-p1-4-");
    const prevHome = process.env.PASEO_HOME;
    // Deliberately point process.env.PASEO_HOME somewhere else to verify options.env isolation!
    process.env.PASEO_HOME = path.join(home, "wrong-host-home");
    try {
      const boards = new BoardStore(path.join(dataRoot, "boards"));
      const taxonomy = new TaxonomyStore(dataRoot);
      const links = new LinkStore({ file: path.join(dataRoot, "links.json"), env });
      const admin = new AdminService({ env, boards, taxonomy, links });
      const workflowSvc = new DesignWorkflowService({ links, env, rootDir: dataRoot });

      const created = await createBlankDesignInLibrary(
        { title: "Archived Guard", archetype: "ui" },
        { env, links },
      );
      await workflowSvc.updateMeta({ key: created.key, slug: created.slug, archived: true });

      // Admin mutateDesign, transitionDesign, updateMeta(title) & legacy canvas tools blocked when archived
      await expect(
        admin.mutateDesign({ op: "rename", designId: `${created.key}/${created.slug}`, title: "Hacked" }, { agentId: "agt_r2_worker" }),
      ).rejects.toThrow(/DESIGN_ARCHIVED|FORBIDDEN_AGENT_ACTION/);
      await expect(
        admin.transitionDesign({ action: "submit_review", designId: `${created.key}/${created.slug}` }, { agentId: "agt_r2_worker" }),
      ).rejects.toThrow(/DESIGN_ARCHIVED|FORBIDDEN_AGENT_ACTION/);
      await expect(
        workflowSvc.updateMeta({ key: created.key, slug: created.slug, title: "Sneaky Rename" }),
      ).rejects.toThrow(/DESIGN_ARCHIVED/);

      // Modern read-only pm_get(design) SUCCEEDS on archived design while legacy aliases are retired
      expect(createDesignTools()).toEqual([]);
      const readDetail = await admin.get({ entity: "design", id: `${created.key}/${created.slug}` });
      expect(readDetail).toBeTruthy();

      // P1-5: export + importDesign under isolated options.env must never write to wrong-host-home
      const handlers = new Map<string, (input: unknown, ctx: unknown) => Promise<unknown>>();
      registerHandlers(
        {
          handle: (contract: { name: string }, fn: (input: unknown, ctx: unknown) => Promise<unknown>) => {
            handlers.set(contract.name, fn);
          },
        } as never,
        () => Date.now(),
        { env },
      );
      const fakeCtx = { paseo: { workspaces: { ref: () => ({ directory: created.directory }) }, config: { get: async () => ({}) } } };
      const wsId = `pn:key:${created.key}`;

      const exported = await handlers.get(exportDesign.name)!({ workspaceId: wsId, slug: created.slug }, fakeCtx) as { base64: string };
      const imported = await handlers.get(importDesign.name)!({ workspaceId: `pn:key:dsn-r3-iso-import`, base64: exported.base64 }, fakeCtx) as { slug: string };
      expect(imported.slug).toBe(created.slug);
      expect(await stat(path.join(home, "wrong-host-home")).catch(() => null)).toBeNull();

      // Read-only runDesignGate (attachReport=false) works strictly with isolated options.env even when process.env.PASEO_HOME is wrong!
      const gateReadOnly = await handlers.get(runDesignGate.name)!(
        { workspaceId: wsId, slug: created.slug, includeExternalUiGate: false, attachReport: false },
        fakeCtx,
      ) as { artboardCount: number };
      expect(gateReadOnly.artboardCount).toBe(1);

      await expect(
        handlers.get(runDesignGate.name)!(
          { workspaceId: wsId, slug: created.slug, includeExternalUiGate: false, attachReport: true },
          fakeCtx,
        ),
      ).rejects.toThrow(/DESIGN_ARCHIVED/);

      await expect(
        handlers.get(syncRevisionToDev.name)!(
          { workspaceId: wsId, slug: created.slug, baselineVersion: "v1.0", requestId: "req-sync-1" },
          fakeCtx,
        ),
      ).rejects.toThrow(/DESIGN_ARCHIVED/);

      // P2-1: pm_link(design_project -> __inbox__) never writes bogus "__inbox__" into entity_links
      await workflowSvc.updateMeta({ key: created.key, slug: created.slug, archived: false });
      await admin.mutateLink(
        {
          action: "link",
          relation: "design_project",
          fromType: "design",
          fromId: `${created.key}/${created.slug}`,
          toType: "project",
          toId: INBOX_PROJECT_ID,
        },
        {},
      );
      const doctor = await runDataDoctor(env);
      expect(doctor.summary.fail).toBe(0);
    } finally {
      if (prevHome === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = prevHome;
    }
  });

  it("Beta-P0-2 (backend/schema): preserves each design's real key when multiple decoupled designs link to the same task", async () => {
    const { home, dataRoot, env } = await makeIsolatedEnv("pn-beta-p0-2-");
    const prevHome = process.env.PASEO_HOME;
    process.env.PASEO_HOME = home;
    try {
      const links = new LinkStore({ file: path.join(dataRoot, "links.json"), env });
      const taskId = "44444444-4444-4444-8444-444444444444";
      const d1 = await createBlankDesignInLibrary({ title: "Alpha Flow", archetype: "ui", taskIds: [taskId] }, { env, links });
      const d2 = await createBlankDesignInLibrary({ title: "Beta Flow", archetype: "ui", taskIds: [taskId] }, { env, links });
      expect(d1.key).not.toBe(d2.key);

      const service = new DesignStatusService({
        root: () => designLibraryRoot(env),
        links,
        noteLaunchRecords: async () => [],
      });
      const statuses = await service.status([taskId]);
      const parsed = designStatusSchema.parse(statuses[taskId]);
      expect(parsed.designs).toHaveLength(2);
      const bySlug = new Map((parsed.designs ?? []).map(d => [d.slug, d.key]));
      expect(bySlug.get(d1.slug)).toBe(d1.key);
      expect(bySlug.get(d2.slug)).toBe(d2.key);
    } finally {
      if (prevHome === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = prevHome;
    }
  });

  it("Alpha-P1-2 & P2-2 & P2-3: legacy baselines report clean isDirty=false without bogus auto-save, working-tree fp caches by stat, and discardRevision syncs currentVersionId", async () => {
    const { home, dataRoot, env } = await makeIsolatedEnv("pn-alpha-p1-2-");
    const prevHome = process.env.PASEO_HOME;
    process.env.PASEO_HOME = home;
    try {
      const links = new LinkStore({ file: path.join(dataRoot, "links.json"), env });
      const legacyKey = "dsn-legacy01";
      const legacySlug = "legacy-baseline";
      const legacyDir = path.join(designLibraryRoot(env), legacyKey, legacySlug);
      await mkdir(legacyDir, { recursive: true });
      await writeFile(
        path.join(legacyDir, "design.json"),
        JSON.stringify({
          version: 1,
          title: "Legacy Baseline",
          kind: "prototype",
          artboards: [{ id: "board-1", title: "Board 1", file: "board-1.html", width: 1440 }],
        }, null, 2),
        "utf8",
      );
      await writeFile(path.join(legacyDir, "board-1.html"), "<!doctype html><html><head><title>Legacy</title></head><body><h1>V1</h1></body></html>", "utf8");
      await writeFile(
        path.join(legacyDir, "workflow.json"),
        JSON.stringify({
          version: 1,
          state: "approved",
          activeBaseline: "v1.0",
          workingVersion: "v1.0",
          pendingChanges: [],
          baselines: [],
          decisions: [],
          updatedAt: "2026-12-30T00:00:00.000Z",
        }, null, 2),
        "utf8",
      );
      // Snapshot the legacy baseline: snapshot.commit hashes workflow.json too (old baseline format),
      // so it diverges from VERSION_CONTENT_IGNORE working-tree hash!
      const snap = await snapshotDesign(
        { key: legacyKey, slug: legacySlug, sourceDir: legacyDir, title: "Legacy Baseline", version: "v1.0" },
        { env },
      );
      await writeFile(
        path.join(legacyDir, "workflow.json"),
        JSON.stringify({
          version: 1,
          state: "approved",
          activeBaseline: "v1.0",
          workingVersion: "v1.0",
          pendingChanges: [],
          baselines: [{ version: "v1.0", commit: snap.commit, approvedAt: "2026-12-30T00:00:00.000Z", changes: [], syncedAgentIds: [] }],
          decisions: [],
          updatedAt: "2026-12-30T00:00:01.000Z",
        }, null, 2),
        "utf8",
      );

      const handlers = new Map<string, (input: unknown, ctx: unknown) => Promise<unknown>>();
      registerHandlers(
        { handle: (contract: { name: string }, fn: (input: unknown, ctx: unknown) => Promise<unknown>) => { handlers.set(contract.name, fn); } } as never,
        () => 1_700_000_000_000,
        { links, env },
      );
      const wsId = `pn:key:${legacyKey}`;

      // 1. Clean legacy baseline MUST report isDirty=false in getDesign
      const cleanView = await handlers.get(getDesign.name)!({ workspaceId: wsId, slug: legacySlug }, { paseo: {} }) as { isDirty: boolean };
      expect(cleanView.isDirty).toBe(false);

      // 2. Cached working-tree fingerprint hits LRU when stats are unchanged and invalidates on write
      const fp1 = await fingerprintDesignWorkingTreeCached(legacyDir);
      const fp2 = await fingerprintDesignWorkingTreeCached(legacyDir);
      expect(fp2).toBe(fp1);

      // 3. switchVersionNode / forkVersionNode on clean legacy baseline MUST NOT auto-create bogus protection nodes
      const switchedSame = await switchVersionNode(legacyDir, "v1.0", { env });
      expect(switchedSame.autoSavedVersion).toBeNull();
      const forkedClean = await forkVersionNode(legacyDir, { fromVersionId: "v1.0", branch: "clean-fork", env });
      expect(forkedClean.autoSavedVersion).toBeNull();
      expect(forkedClean.versionNode.branch).toBe("clean-fork");

      // 4. Editing working file triggers isDirty=true and cache invalidation immediately
      await writeFile(path.join(legacyDir, "board-1.html"), "<!doctype html><html><head><title>Legacy</title></head><body><h1>Edited</h1></body></html>", "utf8");
      const fpAfterEdit = await fingerprintDesignWorkingTreeCached(legacyDir);
      expect(fpAfterEdit).not.toBe(fp1);
      const dirtyView = await handlers.get(getDesign.name)!({ workspaceId: wsId, slug: legacySlug }, { paseo: {} }) as { isDirty: boolean };
      expect(dirtyView.isDirty).toBe(true);

      // 5. Alpha-P2-3: discardRevision restores activeBaseline AND resets currentVersionId to the approved baseline node
      const dRev = await createBlankDesignInLibrary({ title: "Discard Sync", archetype: "ui" }, { env, links });
      const approvedRes = await approveDesign(
        `pn:key:${dRev.key}`,
        dRev.slug,
        { requestId: "req-discard-sync-1" },
        "2026-12-30T01:00:00.000Z",
        async (ver) => {
          const s = await snapshotDesign({ key: dRev.key, slug: dRev.slug, sourceDir: dRev.directory, title: "Discard Sync", version: ver }, { env });
          return { commit: s.commit };
        },
        dRev.key,
        env,
      );
      const approvedVersionId = approvedRes.workflow.currentVersionId!;
      await startRevision(`pn:key:${dRev.key}`, dRev.slug, "Try revision", "2026-12-30T01:05:00.000Z", dRev.key, env);
      await writeFile(path.join(dRev.directory, "board-1.html"), "<!doctype html><html><head><title>Rev</title></head><body><h1>Rev</h1></body></html>", "utf8");
      const revNode = await saveVersionNode(dRev.directory, { label: "rev-wip", env });
      expect(revNode.workflow.currentVersionId).toBe(revNode.versionNode.id);
      expect(revNode.workflow.currentVersionId).not.toBe(approvedVersionId);

      const afterDiscard = await discardRevision(
        `pn:key:${dRev.key}`,
        dRev.slug,
        { requestId: "req-discard-sync-2" },
        "2026-12-30T01:10:00.000Z",
        async (ver) => {
          await restoreDesignSnapshot({ key: dRev.key, slug: dRev.slug, version: ver, targetDir: dRev.directory }, { env });
        },
        dRev.key,
        env,
      );
      expect(afterDiscard.state).toBe("approved");
      expect(afterDiscard.currentVersionId).toBe(approvedVersionId);
    } finally {
      if (prevHome === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = prevHome;
    }
  });

  it("Alpha-P1-3 & P2-4 & P2-5 & P2-7b: hardens manual artboard replacement ($-safe, head-only title, atomic path check, case-insensitive delete) and high-res statKey", async () => {
    const { home, dataRoot, env } = await makeIsolatedEnv("pn-alpha-p1-3-");
    const prevHome = process.env.PASEO_HOME;
    process.env.PASEO_HOME = home;
    try {
      const links = new LinkStore({ file: path.join(dataRoot, "links.json"), env });
      const created = await createBlankDesignInLibrary({ title: "Manual Ops Hardening", archetype: "ui" }, { env, links });
      const wsId = `pn:key:${created.key}`;

      const handlers = new Map<string, (input: unknown, ctx: unknown) => Promise<unknown>>();
      registerHandlers(
        { handle: (contract: { name: string }, fn: (input: unknown, ctx: unknown) => Promise<unknown>) => { handlers.set(contract.name, fn); } } as never,
        () => 1_700_000_000_000,
        { links, env },
      );

      // 1. addManualArtboard description with $`, $$, $&, $' must not corrupt HTML
      const dollarDesc = "Price $100 with $`backtick` and $$ and $& and $' preserved";
      const added = await handlers.get(addManualArtboard.name)!(
        { workspaceId: wsId, slug: created.slug, title: "Pricing Page", description: dollarDesc },
        { paseo: {} },
      ) as { artboard: { id: string; file: string } };
      const addedHtml = await readFile(path.join(created.directory, added.artboard.file), "utf8");
      expect(addedHtml).toContain("Price $100 with $`backtick` and $$ and $&amp; and $&#39; preserved");
      expect(addedHtml.match(/<!doctype html>/gi)).toHaveLength(1);

      // 2. updateManualArtboard only replaces <head><title>, preserves <svg><title>, and stays immune to $` / $$
      const svgHtml = `<!doctype html><html><head><title lang="zh">Old Head Title</title></head><body><svg><title>Keep SVG Title</title></svg></body></html>`;
      await writeFile(path.join(created.directory, added.artboard.file), svgHtml, "utf8");
      const dollarTitle = "Pay $`50` $$ & $'";
      await handlers.get(updateManualArtboard.name)!(
        { workspaceId: wsId, slug: created.slug, artboardId: added.artboard.id, title: dollarTitle },
        { paseo: {} },
      );
      const updatedHtml = await readFile(path.join(created.directory, added.artboard.file), "utf8");
      expect(updatedHtml).toContain("<title>Pay $`50` $$ &amp; $&#39;</title>");
      expect(updatedHtml).toContain("<svg><title>Keep SVG Title</title></svg>");
      expect(updatedHtml.match(/<!doctype html>/gi)).toHaveLength(1);

      // 3. Symlink escape in artboard.file aborts BEFORE writing design.json
      const outsideTarget = path.join(home, "outside-artboard.html");
      await writeFile(outsideTarget, "<!doctype html><html><head><title>Outside</title></head></html>", "utf8");
      await symlink(outsideTarget, path.join(created.directory, "escape-link.html"));
      const manifestPath = path.join(created.directory, "design.json");
      const rawManifest = JSON.parse(await readFile(manifestPath, "utf8"));
      rawManifest.artboards.push({ id: "escape-board", title: "Escape", file: "escape-link.html", width: 1200 });
      await writeFile(manifestPath, JSON.stringify(rawManifest, null, 2), "utf8");
      await expect(
        handlers.get(updateManualArtboard.name)!(
          { workspaceId: wsId, slug: created.slug, artboardId: "escape-board", title: "Mutated Title" },
          { paseo: {} },
        ),
      ).rejects.toThrow();
      const manifestAfterErr = JSON.parse(await readFile(manifestPath, "utf8")) as { artboards: Array<{ id: string; title: string }> };
      expect(manifestAfterErr.artboards.find(b => b.id === "escape-board")?.title).toBe("Escape");
      expect(await readFile(outsideTarget, "utf8")).toContain("<title>Outside</title>");

      // 4. deleteManualArtboard preserves shared HTML file across case-only filename differences
      const sharedFile = path.join(created.directory, "shared-page.html");
      await writeFile(sharedFile, "<!doctype html><p>Shared</p>", "utf8");
      const m2 = JSON.parse(await readFile(manifestPath, "utf8"));
      m2.artboards = m2.artboards.filter((b: { id: string }) => b.id !== "escape-board");
      m2.artboards.push(
        { id: "case-lower", title: "Lower", file: "shared-page.html", width: 1200 },
        { id: "case-upper", title: "Upper", file: "Shared-Page.html", width: 1200 },
      );
      await writeFile(manifestPath, JSON.stringify(m2, null, 2), "utf8");
      await handlers.get(deleteManualArtboard.name)!(
        { workspaceId: wsId, slug: created.slug, artboardId: "case-lower" },
        { paseo: {} },
      );
      expect((await stat(sharedFile)).isFile()).toBe(true);

      // 5. statKey includes ino:size:mtimeNs:ctimeNs and detects same-length replacement immediately
      const probeFile = path.join(created.directory, "probe.txt");
      await writeFile(probeFile, "AAAA", "utf8");
      const key1 = await statKey(probeFile);
      expect(key1.split(":").length).toBeGreaterThanOrEqual(5);
      // Replace via temp-file rename (different inode, identical byte length)
      const tmpProbe = path.join(created.directory, "probe.tmp");
      await writeFile(tmpProbe, "BBBB", "utf8");
      const { rename } = await import("node:fs/promises");
      await rename(tmpProbe, probeFile);
      const key2 = await statKey(probeFile);
      expect(key2).not.toBe(key1);
    } finally {
      if (prevHome === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = prevHome;
    }
  });

  it("Batch-2 P1: saveArtboardContent supports blocks & html modes, enforces archive guard, passes design_check, and preserves approved state while surfacing isDirty", async () => {
    const { home, dataRoot, env } = await makeIsolatedEnv("pn-b2-save-content-");
    const prevHome = process.env.PASEO_HOME;
    process.env.PASEO_HOME = home;
    try {
      const links = new LinkStore({ file: path.join(dataRoot, "links.json"), env });
      const stateBus = new WorkspaceStateBus();
      const emittedReasons: string[] = [];
      stateBus.subscribe("*", (event) => { emittedReasons.push(event.reason); });
      const workflowSvc = new DesignWorkflowService({ links, stateBus, rootDir: dataRoot, env });

      const created = await createBlankDesignInLibrary({ title: "Editable Doc", archetype: "spec" }, { env, links });
      const wsId = `pn:key:${created.key}`;
      const handlers = new Map<string, (input: unknown, ctx: unknown) => Promise<unknown>>();
      registerHandlers(
        { handle: (contract: { name: string }, fn: (input: unknown, ctx: unknown) => Promise<unknown>) => { handlers.set(contract.name, fn); } } as never,
        () => 1_700_000_000_000,
        { links, stateBus, env },
      );

      // 1. Blocks mode: semantic escaped HTML, tokens.css, data-dc-id anchors, 390px reflow, title sync, 0 design_check errors
      const blocksRes = (await handlers.get(saveArtboardContent.name)!(
        {
          workspaceId: wsId,
          slug: created.slug,
          artboardId: "board-1",
          mode: "blocks",
          title: "支付网关方案 <v2>",
          subtitle: "覆盖同步回调 & 幂等重试",
          blocks: [
            { heading: "核心边界", body: "仅处理 <script>alert(1)</script> 之外的纯文本\n\n支持双端自适应。" },
            { heading: "失败降级", body: "超时自动进入补偿队列。" },
          ],
        },
        { paseo: {} },
      )) as { artboard: { id: string; title: string; file: string }; html: string };

      expect(blocksRes.artboard.title).toBe("支付网关方案 <v2>");
      expect(blocksRes.html).toContain('data-dc-template="blocks-v1"');
      expect(blocksRes.html).toContain('href="tokens.css"');
      expect(blocksRes.html).toContain('href="tweaks.css"');
      expect(blocksRes.html).toContain('data-dc-id="board-title"');
      expect(blocksRes.html).toContain('data-dc-id="board-description"');
      expect(blocksRes.html).toContain('data-dc-id="block-1"');
      expect(blocksRes.html).toContain('data-dc-id="block-2"');
      expect(blocksRes.html).toContain("@media (max-width: 820px)");
      expect(blocksRes.html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
      expect(blocksRes.html).not.toContain("<script>alert(1)</script>");
      expect(emittedReasons).toContain("design");

      const findings = checkPages([{ file: blocksRes.artboard.file, html: blocksRes.html, reflow: true }], { archetype: "spec" });
      expect(findings.filter((f) => f.level === "error")).toEqual([]);

      // Approve design, then edit via saveArtboardContent -> keeps approved state (no silent downgrade) and surfaces isDirty=true!
      await handlers.get(approveDesignRpc.name)!(
        { workspaceId: wsId, slug: created.slug, requestId: "req-approve-save-content" },
        { paseo: {} },
      );
      expect((await readWorkflowFromDir(created.directory)).state).toBe("approved");

      // 0. RPC schema rejects path traversal in slug / artboardId via slugSchema
      expect(
        saveArtboardContent.input.safeParse({
          workspaceId: wsId,
          slug: "../escape",
          artboardId: "board-1",
          mode: "blocks",
        }).success,
      ).toBe(false);
      expect(
        saveArtboardContent.input.safeParse({
          workspaceId: wsId,
          slug: created.slug,
          artboardId: "../escape",
          mode: "blocks",
        }).success,
      ).toBe(false);

      // 2. HTML fragment mode wraps in tokens.css document shell (including fragments mentioning <html> mid-body!)
      const fragRes = (await handlers.get(saveArtboardContent.name)!(
        {
          workspaceId: wsId,
          slug: created.slug,
          artboardId: "board-1",
          mode: "html",
          title: "自定义片段页",
          html: '<section class="card" data-dc-id="custom-frag"><h2>Fragment Body</h2><p>Compare <html> tag inline</p></section>',
        },
        { paseo: {} },
      )) as { artboard: { title: string }; html: string };
      expect(fragRes.artboard.title).toBe("自定义片段页");
      expect(fragRes.html).toContain("<!doctype html>");
      expect(fragRes.html).toContain('href="tokens.css"');
      expect(fragRes.html).toContain('data-dc-id="custom-frag"');
      expect((await readWorkflowFromDir(created.directory)).state).toBe("approved");
      const dirtyView = (await handlers.get(getDesign.name)!({ workspaceId: wsId, slug: created.slug }, { paseo: {} })) as { isDirty: boolean };
      expect(dirtyView.isDirty).toBe(true);

      // 3. Full HTML document mode preserves user HTML verbatim; empty HTML is rejected
      const fullDoc = "<!doctype html>\n<html><head><title>Custom Full</title></head><body><main><h1>Verbatim</h1></main></body></html>";
      const fullRes = (await handlers.get(saveArtboardContent.name)!(
        { workspaceId: wsId, slug: created.slug, artboardId: "board-1", mode: "html", html: fullDoc },
        { paseo: {} },
      )) as { html: string };
      expect(fullRes.html).toBe(fullDoc);
      expect(await readFile(path.join(created.directory, "board-1.html"), "utf8")).toBe(fullDoc);

      await expect(
        handlers.get(saveArtboardContent.name)!(
          { workspaceId: wsId, slug: created.slug, artboardId: "board-1", mode: "html", html: "   \n  " },
          { paseo: {} },
        ),
      ).rejects.toThrow(/empty/i);

      // 4. Archived design rejects saveArtboardContent with DESIGN_ARCHIVED
      await workflowSvc.updateMeta({ key: created.key, slug: created.slug, archived: true });
      await expect(
        handlers.get(saveArtboardContent.name)!(
          { workspaceId: wsId, slug: created.slug, artboardId: "board-1", mode: "blocks", title: "Blocked" },
          { paseo: {} },
        ),
      ).rejects.toThrow("DESIGN_ARCHIVED");
    } finally {
      if (prevHome === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = prevHome;
    }
  });

  it("Batch-2 P1: approving writes solely to versions/ without duplicating baselines/, while keeping legacy baselines/ read-only compatible", async () => {
    const { home, dataRoot, env } = await makeIsolatedEnv("pn-b2-versions-only-");
    const prevHome = process.env.PASEO_HOME;
    process.env.PASEO_HOME = home;
    try {
      const links = new LinkStore({ file: path.join(dataRoot, "links.json"), env });
      const created = await createBlankDesignInLibrary({ title: "Versions Only Approval", archetype: "ui" }, { env, links });
      const wsId = `pn:key:${created.key}`;
      const handlers = new Map<string, (input: unknown, ctx: unknown) => Promise<unknown>>();
      registerHandlers(
        { handle: (contract: { name: string }, fn: (input: unknown, ctx: unknown) => Promise<unknown>) => { handlers.set(contract.name, fn); } } as never,
        () => 1_700_000_000_000,
        { links, env },
      );

      // 1. Approve via RPC -> writes approved node under versions/<id>/ and NEVER creates baselines/ on disk
      const approvedRpc = (await handlers.get(approveDesignRpc.name)!(
        { workspaceId: wsId, slug: created.slug, note: "First lock", requestId: "req-vonly-1" },
        { paseo: {} },
      )) as { workflow: { activeBaseline: string; primaryVersionId: string; versions: Array<{ id: string; approved: boolean; snapshotRef: string }> } };

      expect(approvedRpc.workflow.activeBaseline).toBe("v1.0");
      expect(approvedRpc.workflow.primaryVersionId).toBeTruthy();
      const approvedNode = approvedRpc.workflow.versions.find((v) => v.id === approvedRpc.workflow.primaryVersionId);
      expect(approvedNode?.approved).toBe(true);
      expect(approvedNode?.snapshotRef).toMatch(/^versions\//);
      expect(await stat(path.join(created.directory, "baselines")).catch(() => null)).toBeNull();
      expect((await stat(path.join(created.directory, approvedNode!.snapshotRef, "board-1.html"))).isFile()).toBe(true);

      // 2. Also verify saveVersionNode({ approved: true }) does not create baselines/ either
      const boardFile = path.join(created.directory, "board-1.html");
      const v1Html = await readFile(boardFile, "utf8");
      await writeFile(boardFile, v1Html.replace("Versions Only Approval", "V1.1 Copy"), "utf8");
      const approvedViaSave = await saveVersionNode(created.directory, { approved: true, note: "Second lock", env });
      expect(approvedViaSave.versionNode.approved).toBe(true);
      expect(approvedViaSave.workflow.activeBaseline).toBe("v1.1");
      expect(approvedViaSave.workflow.primaryVersionId).toBe(approvedViaSave.versionNode.id);
      expect(await stat(path.join(created.directory, "baselines")).catch(() => null)).toBeNull();

      // 3. Reading baselineVersion, computing diff from baseline, and discarding revision all resolve through versions/!
      const baselineView = (await handlers.get(getDesign.name)!(
        { workspaceId: wsId, slug: created.slug, baselineVersion: "v1.0" },
        { paseo: {} },
      )) as { artboards: Array<{ html: string }> };
      expect(baselineView.artboards[0]?.html).toContain("Versions Only Approval");

      const diffRes = await computeDesignDiffForDir(created.directory, {
        activeBaseline: "v1.0",
        availableBaselines: ["v1.0", "v1.1"],
        availableRevisions: [],
        diffFrom: "v1.0",
        diffTo: "working",
      });
      expect(diffRes.available).toBe(true);
      if (diffRes.available) {
        expect(diffRes.unchanged).toBe(false);
        expect(diffRes.modifiedFiles.some((f) => f.file === "board-1.html")).toBe(true);
      }

      // Start revision, dirty board-1.html, then discardRevision RPC -> restores v1.1 from versions/!
      await handlers.get(startRevisionRpc.name)!({ workspaceId: wsId, slug: created.slug, reason: "Experiment" }, { paseo: {} });
      await writeFile(boardFile, "<!doctype html><html><body><h1>Temporary Revision</h1></body></html>", "utf8");
      await handlers.get(discardRevisionRpc.name)!(
        { workspaceId: wsId, slug: created.slug, confirm: true, requestId: "req-discard-vonly" },
        { paseo: {} },
      );
      expect(await readFile(boardFile, "utf8")).toContain("V1.1 Copy");
      expect((await readWorkflowFromDir(created.directory)).state).toBe("approved");

      // 4. Legacy design with ONLY baselines/v1.0/ on disk (no versions/) stays 100% read-only compatible
      const legacyKey = "dsn-legcompat";
      const legacySlug = "old-baseline-only";
      const legacyDir = path.join(designLibraryRoot(env), legacyKey, legacySlug);
      await mkdir(path.join(legacyDir, "baselines", "v1.0"), { recursive: true });
      const legacyManifest = JSON.stringify({
        version: 1,
        title: "Old Baseline Only",
        kind: "prototype",
        artboards: [{ id: "main", title: "Main", file: "main.html", width: 1200 }],
      }, null, 2);
      const legacyHtml = "<!doctype html><html><head><title>Legacy V1</title></head><body><h1>Legacy Snap</h1></body></html>";
      const legacyWf = {
        version: 1 as const,
        state: "approved" as const,
        activeBaseline: "v1.0",
        workingVersion: "v1.0",
        pendingChanges: [],
        baselines: [{ version: "v1.0", commit: "abcdef123456", approvedAt: "2026-12-20T00:00:00.000Z", changes: [], syncedAgentIds: [] }],
        decisions: [],
        updatedAt: "2026-12-20T00:00:00.000Z",
      };
      await writeFile(path.join(legacyDir, "design.json"), legacyManifest, "utf8");
      await writeFile(path.join(legacyDir, "main.html"), legacyHtml, "utf8");
      await writeFile(path.join(legacyDir, "workflow.json"), JSON.stringify(legacyWf, null, 2), "utf8");
      await writeFile(path.join(legacyDir, "baselines", "v1.0", "design.json"), legacyManifest, "utf8");
      await writeFile(path.join(legacyDir, "baselines", "v1.0", "main.html"), legacyHtml, "utf8");

      const derived = deriveVersionTree(legacyWf);
      expect(derived.versions).toHaveLength(1);
      expect(derived.versions[0]?.snapshotRef).toBe("baselines/v1.0");
      expect(await resolveVersionSnapshotDir(legacyDir, "v1.0")).toBe(path.join(legacyDir, "baselines", "v1.0"));
      const legacyView = (await handlers.get(getDesign.name)!(
        { workspaceId: `pn:key:${legacyKey}`, slug: legacySlug, versionId: "v1.0" },
        { paseo: {} },
      )) as { artboards: Array<{ html: string }> };
      expect(legacyView.artboards[0]?.html).toContain("Legacy Snap");
    } finally {
      if (prevHome === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = prevHome;
    }
  });

  it("Batch-2 P1: createSqliteWalWatcher ignores same-connection writes and emits board/design on external PRAGMA data_version commit", async () => {
    const { dataRoot, env } = await makeIsolatedEnv("pn-b2-wal-bridge-");
    const db = openUnifiedDb(dataRoot, env);
    const dbPath = unifiedDbPath(dataRoot, env);
    const stateBus = new WorkspaceStateBus();
    const received: Array<{ workspaceId: string; reason: string }> = [];
    stateBus.subscribe("*", (event) => {
      received.push({ workspaceId: event.workspaceId, reason: event.reason });
    });

    const getDataVersion = (): number | null => {
      const row = db.prepare("PRAGMA data_version").get() as { data_version?: number } | undefined;
      return typeof row?.data_version === "number" ? row.data_version : null;
    };

    const watcher = createSqliteWalWatcher(
      dbPath,
      getDataVersion,
      () => {
        stateBus.emit("*", "board");
        stateBus.emit("*", "design");
      },
      { debounceMs: 40 },
    );

    const externalDb = new DatabaseSync(dbPath, { timeout: 5000 });
    try {
      // 1. Same-process / same-connection write MUST NOT bump PRAGMA data_version or emit false events
      db.prepare("INSERT OR REPLACE INTO schema_meta (key, value, updated_at) VALUES (?, ?, ?)").run(
        "in_process_probe",
        "1",
        new Date().toISOString(),
      );
      await new Promise<void>((resolve) => setTimeout(resolve, 120));
      expect(received).toEqual([]);

      // 2. External connection commit (simulating CLI / Stdio MCP process) bumps PRAGMA data_version -> emits board + design!
      externalDb.prepare("INSERT OR REPLACE INTO schema_meta (key, value, updated_at) VALUES (?, ?, ?)").run(
        "external_cli_probe",
        "2",
        new Date().toISOString(),
      );
      const deadline = Date.now() + 2000;
      while (received.length < 2 && Date.now() < deadline) {
        await new Promise<void>((resolve) => setTimeout(resolve, 25));
      }
      expect(received.map((e) => e.reason)).toEqual(["board", "design"]);

      // 3. After stop(), further external commits emit nothing (watcher closed cleanly)
      watcher.stop();
      const countBefore = received.length;
      externalDb.prepare("INSERT OR REPLACE INTO schema_meta (key, value, updated_at) VALUES (?, ?, ?)").run(
        "after_stop_probe",
        "3",
        new Date().toISOString(),
      );
      await new Promise<void>((resolve) => setTimeout(resolve, 120));
      expect(received.length).toBe(countBefore);
    } finally {
      watcher.stop();
      externalDb.close();
    }
  });

  it("Wave-1A P0-1/P0-2 & Perf#1: getArtboardSource reads raw disk HTML, saveArtboardContent blocks inlined HTML / stale expectedSource / destructive blocks overwrite, and handlers emit fine-grained stateBus reasons", async () => {
    const { home, dataRoot, env } = await makeIsolatedEnv("pn-w1a-raw-source-");
    const prevHome = process.env.PASEO_HOME;
    process.env.PASEO_HOME = home;
    try {
      const links = new LinkStore({ file: path.join(dataRoot, "links.json"), env });
      const stateBus = new WorkspaceStateBus();
      const reasons: string[] = [];
      stateBus.subscribe("*", (event) => {
        reasons.push(event.reason);
      });

      const created = await createBlankDesignInLibrary({ title: "Raw Source Guard", archetype: "spec" }, { env, links });
      const wsId = `pn:key:${created.key}`;
      const handlers = new Map<string, (input: unknown, ctx: unknown) => Promise<unknown>>();
      registerHandlers(
        { handle: (contract: { name: string }, fn: (input: unknown, ctx: unknown) => Promise<unknown>) => { handlers.set(contract.name, fn); } } as never,
        () => 1_700_000_000_000,
        { links, stateBus, env },
      );

      // Write tokens.css and an artboard referencing it + tweaks.css, plus an SVG to simulate a rich AI artboard.
      await writeFile(path.join(created.directory, "tokens.css"), ":root { --brand: #1d4ed8; }\n", "utf8");
      const complexAiHtml = [
        "<!doctype html>",
        '<html lang="zh-CN">',
        '<head><meta charset="utf-8"><title>AI Complex</title><link rel="stylesheet" href="tokens.css"><link rel="stylesheet" href="tweaks.css"></head>',
        '<body><main data-dc-id="root"><h1 data-dc-id="hero-title">Complex AI Board</h1><svg viewBox="0 0 100 40"><rect width="100" height="40" /></svg></main></body>',
        "</html>",
        "",
      ].join("\n");
      const boardFile = path.join(created.directory, "board-1.html");
      await writeFile(boardFile, complexAiHtml, "utf8");

      // 1. getDesign returns inlined HTML (with data-dc-href="tokens.css"), while getArtboardSource returns raw disk HTML!
      const renderedView = (await handlers.get(getDesign.name)!({ workspaceId: wsId, slug: created.slug }, { paseo: {} })) as {
        artboards: Array<{ html: string; source: string }>;
      };
      expect(renderedView.artboards[0]!.html).toContain('data-dc-href="tokens.css"');

      const rawSource = (await handlers.get(getArtboardSource.name)!(
        { workspaceId: wsId, slug: created.slug, artboardId: "board-1" },
        { paseo: {} },
      )) as { rawHtml: string; source: string; isBlocksTemplate: boolean };
      expect(rawSource.rawHtml).toBe(complexAiHtml);
      expect(rawSource.rawHtml).toContain('<link rel="stylesheet" href="tokens.css">');
      expect(rawSource.rawHtml).not.toContain("data-dc-href=");
      expect(rawSource.source).toBe(renderedView.artboards[0]!.source);
      expect(rawSource.isBlocksTemplate).toBe(false);
      expect(isBlocksTemplateHtml(complexAiHtml)).toBe(false);
      expect(isBlocksTemplateHtml('<!doctype html><html data-dc-template="blocks-v1"><body><main></main></body></html>')).toBe(true);
      expect(isBlocksTemplateHtml('<!doctype html><html data-dc-template="blocks-v1"><body><script>alert(1)</script></body></html>')).toBe(false);

      // 2. saveArtboardContent(mode="html") rejects inlined preview HTML carrying data-dc-href= or data-dc-src=
      await expect(
        handlers.get(saveArtboardContent.name)!(
          {
            workspaceId: wsId,
            slug: created.slug,
            artboardId: "board-1",
            mode: "html",
            html: renderedView.artboards[0]!.html,
            expectedSource: rawSource.source,
          },
          { paseo: {} },
        ),
      ).rejects.toThrow(/INLINED_HTML_REJECTED/);

      await expect(
        handlers.get(saveArtboardContent.name)!(
          {
            workspaceId: wsId,
            slug: created.slug,
            artboardId: "board-1",
            mode: "html",
            html: '<!doctype html><html><body><script data-dc-src="app.js">console.log(1)</script></body></html>',
          },
          { paseo: {} },
        ),
      ).rejects.toThrow(/INLINED_HTML_REJECTED/);
      expect(await readFile(boardFile, "utf8")).toBe(complexAiHtml);

      // 3. Optimistic concurrency: stale expectedSource throws ConflictError without modifying disk
      await expect(
        handlers.get(saveArtboardContent.name)!(
          {
            workspaceId: wsId,
            slug: created.slug,
            artboardId: "board-1",
            mode: "html",
            html: complexAiHtml.replace("Complex AI Board", "Stale Write"),
            expectedSource: "0000000000000000",
          },
          { paseo: {} },
        ),
      ).rejects.toThrow(ConflictError);
      expect(await readFile(boardFile, "utf8")).toBe(complexAiHtml);

      // Matching expectedSource succeeds and returns the new source hash
      const editedAiHtml = complexAiHtml.replace("Complex AI Board", "Updated AI Board");
      const savedHtml = (await handlers.get(saveArtboardContent.name)!(
        {
          workspaceId: wsId,
          slug: created.slug,
          artboardId: "board-1",
          mode: "html",
          html: editedAiHtml,
          expectedSource: rawSource.source,
        },
        { paseo: {} },
      )) as { html: string; source: string };
      expect(savedHtml.html).toBe(editedAiHtml);
      expect(savedHtml.source).toBeTruthy();
      expect(savedHtml.source).not.toBe(rawSource.source);

      // 4. Destructive blocks overwrite guard: refuses overwriting complex AI board unless allowDestructiveOverwrite=true
      await expect(
        handlers.get(saveArtboardContent.name)!(
          {
            workspaceId: wsId,
            slug: created.slug,
            artboardId: "board-1",
            mode: "blocks",
            title: "Wipe Attempt",
            blocks: [{ heading: "Only Block", body: "Text" }],
            expectedSource: savedHtml.source,
          },
          { paseo: {} },
        ),
      ).rejects.toThrow(/DESTRUCTIVE_BLOCKS_OVERWRITE/);
      expect(await readFile(boardFile, "utf8")).toBe(editedAiHtml);

      const forcedBlocks = (await handlers.get(saveArtboardContent.name)!(
        {
          workspaceId: wsId,
          slug: created.slug,
          artboardId: "board-1",
          mode: "blocks",
          title: "Intentional Blocks Reset",
          blocks: [{ heading: "Section 1", body: "Converted cleanly." }],
          expectedSource: savedHtml.source,
          allowDestructiveOverwrite: true,
        },
        { paseo: {} },
      )) as { html: string; source: string };
      expect(forcedBlocks.html).toContain('data-dc-template="blocks-v1"');
      expect(forcedBlocks.html).toContain('href="tokens.css"');
      expect(forcedBlocks.html).toContain('href="tweaks.css"');

      // Once converted to blocks-v1, subsequent getArtboardSource reports isBlocksTemplate=true and blocks saves need no override
      const blocksSource = (await handlers.get(getArtboardSource.name)!(
        { workspaceId: wsId, slug: created.slug, artboardId: "board-1" },
        { paseo: {} },
      )) as { isBlocksTemplate: boolean; source: string };
      expect(blocksSource.isBlocksTemplate).toBe(true);
      expect(blocksSource.source).toBe(forcedBlocks.source);

      const secondBlocks = (await handlers.get(saveArtboardContent.name)!(
        {
          workspaceId: wsId,
          slug: created.slug,
          artboardId: "board-1",
          mode: "blocks",
          title: "Second Blocks Edit",
          blocks: [{ heading: "Updated", body: "Still template-safe." }],
          expectedSource: blocksSource.source,
        },
        { paseo: {} },
      )) as { source: string };
      expect(secondBlocks.source).not.toBe(blocksSource.source);

      // 5. Perf #1: verify fine-grained stateBus reasons for comment vs tweak vs structural mutations
      reasons.length = 0;
      const anchor = {
        artboardId: "board-1",
        path: "body > main > header > h1",
        tag: "h1",
        text: "Second Blocks Edit",
        html: "<h1>Second Blocks Edit</h1>",
        rect: { x: 0, y: 0, width: 100, height: 24 },
      };
      const addedComment = (await handlers.get(addComment.name)!(
        { workspaceId: wsId, slug: created.slug, body: "Check spacing", anchor },
        { paseo: {} },
      )) as { comment: { id: string } };
      await handlers.get(updateComment.name)!(
        { workspaceId: wsId, slug: created.slug, id: addedComment.comment.id, status: "resolved" },
        { paseo: {} },
      );
      await handlers.get(deleteComment.name)!(
        { workspaceId: wsId, slug: created.slug, id: addedComment.comment.id },
        { paseo: {} },
      );
      expect(reasons.splice(0)).toEqual(["design:comment", "design:comment", "design:comment"]);

      await handlers.get(moveArtboard.name)!(
        { workspaceId: wsId, slug: created.slug, artboardId: "board-1", position: { x: 120, y: 80 } },
        { paseo: {} },
      );
      const movedElem = (await handlers.get(moveElement.name)!(
        {
          workspaceId: wsId,
          slug: created.slug,
          artboardId: "board-1",
          dcId: "board-title",
          style: { translate: "4px 2px" },
          expected: secondBlocks.source,
        },
        { paseo: {} },
      )) as { source: string };
      const editedText = (await handlers.get(editText.name)!(
        {
          workspaceId: wsId,
          slug: created.slug,
          artboardId: "board-1",
          target: { dcId: "board-title", path: [], index: 0 },
          before: "Second Blocks Edit",
          after: "Second Blocks Edited",
          expected: movedElem.source,
        },
        { paseo: {} },
      )) as { source: string };
      await handlers.get(saveTweaks.name)!(
        { workspaceId: wsId, slug: created.slug, values: {} },
        { paseo: {} },
      );
      expect(movedElem.source).toBeTruthy();
      expect(editedText.source).toBeTruthy();
      expect(reasons.splice(0)).toEqual(["design:tweak", "design:tweak", "design:tweak", "design:tweak"]);

      await handlers.get(saveDesignVersion.name)!(
        { workspaceId: wsId, slug: created.slug, label: "v2-check" },
        { paseo: {} },
      );
      expect(reasons.splice(0)).toEqual(["design"]);
    } finally {
      if (prevHome === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = prevHome;
    }
  });

  it("Wave-1A P0-4: refuses overwriting corrupt workflow.json on write paths and rolls back working directory when writeWorkflowSafe fails during switch/fork", async () => {
    const { home, dataRoot, env } = await makeIsolatedEnv("pn-w1a-wf-corrupt-");
    const prevHome = process.env.PASEO_HOME;
    process.env.PASEO_HOME = home;
    try {
      const links = new LinkStore({ file: path.join(dataRoot, "links.json"), env });
      const created = await createBlankDesignInLibrary({ title: "Corrupt Shield", archetype: "ui" }, { env, links });
      const dir = created.directory;
      const wfPath = path.join(dir, "workflow.json");

      // 1. Corrupt JSON syntax in workflow.json -> every version-tree write path throws WORKFLOW_CORRUPT without overwriting file
      const brokenJson = "{ not-valid-json";
      await writeFile(wfPath, brokenJson, "utf8");
      await expect(saveVersionNode(dir, { label: "v2", env })).rejects.toThrow(/WORKFLOW_CORRUPT:/);
      await expect(forkVersionNode(dir, { branch: "alt", env })).rejects.toThrow(/WORKFLOW_CORRUPT:/);
      await expect(switchVersionNode(dir, "v1", { env })).rejects.toThrow(/WORKFLOW_CORRUPT:/);
      await expect(setPrimaryVersionNode(dir, "v1", { env })).rejects.toThrow(/WORKFLOW_CORRUPT:/);
      expect(await readFile(wfPath, "utf8")).toBe(brokenJson);

      // 2. Invalid Zod schema in workflow.json -> also throws WORKFLOW_CORRUPT without overwriting file
      const brokenSchema = JSON.stringify({ version: 1, state: "bogus_lifecycle_state" });
      await writeFile(wfPath, brokenSchema, "utf8");
      await expect(saveVersionNode(dir, { label: "v2", env })).rejects.toThrow(/WORKFLOW_CORRUPT:/);
      await expect(forkVersionNode(dir, { branch: "alt", env })).rejects.toThrow(/WORKFLOW_CORRUPT:/);
      await expect(switchVersionNode(dir, "v1", { env })).rejects.toThrow(/WORKFLOW_CORRUPT:/);
      await expect(setPrimaryVersionNode(dir, "v1", { env })).rejects.toThrow(/WORKFLOW_CORRUPT:/);
      expect(await readFile(wfPath, "utf8")).toBe(brokenSchema);

      // 3. switchVersionNode / forkVersionNode rollback working tree when writeWorkflowSafe fails (and clean .checkout-backup-*)
      const dRoll = await createBlankDesignInLibrary({ title: "Checkout Tx Rollback", archetype: "ui" }, { env, links });
      const rollDir = dRoll.directory;
      const boardFile = path.join(rollDir, "board-1.html");
      const v1Html = await readFile(boardFile, "utf8");
      await writeFile(path.join(rollDir, "only-v1.html"), "<!doctype html><p>v1 only</p>", "utf8");
      const vWithOnlyV1 = await saveVersionNode(rollDir, { label: "v-with-only-v1", env });
      // Now advance to next version: modify board-1.html, delete only-v1.html, add only-v2.html
      const v2Html = v1Html.replace("Checkout Tx Rollback", "V2 Live Content");
      await writeFile(boardFile, v2Html, "utf8");
      await rm(path.join(rollDir, "only-v1.html"), { force: true });
      await writeFile(path.join(rollDir, "only-v2.html"), "<!doctype html><p>v2 only</p>", "utf8");
      const vLive = await saveVersionNode(rollDir, { label: "v-live", env });

      let backupExistedDuringSwitchWrite = false;
      await expect(
        switchVersionNode(rollDir, vWithOnlyV1.versionNode.id, {
          env,
          writeWorkflow: async () => {
            const entries = await readdir(rollDir);
            backupExistedDuringSwitchWrite = entries.some((name) => name.startsWith(".checkout-backup-"));
            throw new Error("SIMULATED_WORKFLOW_WRITE_FAILURE");
          },
        }),
      ).rejects.toThrow("SIMULATED_WORKFLOW_WRITE_FAILURE");

      expect(backupExistedDuringSwitchWrite).toBe(true);
      expect(await readFile(boardFile, "utf8")).toBe(v2Html);
      expect(await readFile(path.join(rollDir, "only-v2.html"), "utf8")).toBe("<!doctype html><p>v2 only</p>");
      expect(await stat(path.join(rollDir, "only-v1.html")).catch(() => null)).toBeNull();
      expect((await readWorkflowFromDir(rollDir)).currentVersionId).toBe(vLive.versionNode.id);
      expect((await readdir(rollDir)).some((name) => name.startsWith(".checkout-backup-"))).toBe(false);

      // Verify forkVersionNode also rolls back working tree + removes orphan version dir & backup dir on writeWorkflow failure
      let backupExistedDuringForkWrite = false;
      const versionsBeforeFork = await readdir(path.join(rollDir, "versions"));
      await expect(
        forkVersionNode(rollDir, {
          fromVersionId: vWithOnlyV1.versionNode.id,
          branch: "failed-fork",
          env,
          writeWorkflow: async () => {
            const entries = await readdir(rollDir);
            backupExistedDuringForkWrite = entries.some((name) => name.startsWith(".checkout-backup-"));
            throw new Error("SIMULATED_FORK_WORKFLOW_FAILURE");
          },
        }),
      ).rejects.toThrow("SIMULATED_FORK_WORKFLOW_FAILURE");

      expect(backupExistedDuringForkWrite).toBe(true);
      expect(await readFile(boardFile, "utf8")).toBe(v2Html);
      expect(await readFile(path.join(rollDir, "only-v2.html"), "utf8")).toBe("<!doctype html><p>v2 only</p>");
      expect(await stat(path.join(rollDir, "only-v1.html")).catch(() => null)).toBeNull();
      expect((await readWorkflowFromDir(rollDir)).currentVersionId).toBe(vLive.versionNode.id);
      expect(await readdir(path.join(rollDir, "versions"))).toEqual(versionsBeforeFork);
      expect((await readdir(rollDir)).some((name) => name.startsWith(".checkout-backup-"))).toBe(false);
    } finally {
      if (prevHome === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = prevHome;
    }
  });

  it("Wave-3 Server P1/P2: approved editText/saveTweaks/moveElement transition broadcasts 'design', leading HTML comments skip fragment wrapping, discardRevision rolls back on workflow write failure, addArtboard/renameLibraryDesign share dir lock, and i18n reads DB read-only", async () => {
    const { home, dataRoot, env } = await makeIsolatedEnv("pn-w3-srv-");
    const prevHome = process.env.PASEO_HOME;
    process.env.PASEO_HOME = home;
    try {
      const links = new LinkStore({ file: path.join(dataRoot, "links.json"), env });
      const stateBus = new WorkspaceStateBus();
      const reasons: string[] = [];
      stateBus.subscribe("*", (event) => {
        reasons.push(event.reason);
      });

      const created = await createBlankDesignInLibrary({ title: "Wave3 Guard", archetype: "ui" }, { env, links });
      const wsId = `pn:key:${created.key}`;
      const handlers = new Map<string, (input: unknown, ctx: unknown) => Promise<unknown>>();
      registerHandlers(
        { handle: (contract: { name: string }, fn: (input: unknown, ctx: unknown) => Promise<unknown>) => { handlers.set(contract.name, fn); } } as never,
        () => 1_700_000_000_000,
        { links, stateBus, env },
      );

      // 1. P1 #1: approved -> revising transition via editText / saveTweaks / moveElement emits "design",
      //    while subsequent edits already in "revising" emit "design:tweak".
      await handlers.get(approveDesignRpc.name)!(
        { workspaceId: wsId, slug: created.slug, note: "Lock v1", requestId: "req-w3-approve-1" },
        { paseo: {} },
      );
      expect((await readWorkflowFromDir(created.directory)).state).toBe("approved");

      const src1 = (await handlers.get(getArtboardSource.name)!(
        { workspaceId: wsId, slug: created.slug, artboardId: "board-1" },
        { paseo: {} },
      )) as { source: string };
      reasons.length = 0;

      const editRes1 = (await handlers.get(editText.name)!(
        {
          workspaceId: wsId,
          slug: created.slug,
          artboardId: "board-1",
          target: { dcId: "screen-title", path: [], index: 0 },
          before: "Wave3 Guard",
          after: "Wave3 Edited",
          expected: src1.source,
        },
        { paseo: {} },
      )) as Record<string, unknown>;
      expect((await readWorkflowFromDir(created.directory)).state).toBe("drafting");
      expect(reasons.splice(0)).toEqual(["design"]);
      expect("workflowChanged" in editRes1).toBe(false);

      // Second edit while already in revision draft -> no workflow transition -> "design:tweak".
      await handlers.get(editText.name)!(
        {
          workspaceId: wsId,
          slug: created.slug,
          artboardId: "board-1",
          target: { dcId: "screen-title", path: [], index: 0 },
          before: "Wave3 Edited",
          after: "Wave3 Edited Again",
          expected: editRes1.source as string,
        },
        { paseo: {} },
      );
      expect(reasons.splice(0)).toEqual(["design:tweak"]);

      // Re-approve, then saveTweaks -> approved -> revising emits "design", repeat emits "design:tweak".
      await handlers.get(approveDesignRpc.name)!(
        { workspaceId: wsId, slug: created.slug, note: "Lock v2", requestId: "req-w3-approve-2" },
        { paseo: {} },
      );
      expect((await readWorkflowFromDir(created.directory)).state).toBe("approved");
      reasons.length = 0;

      const tweakRes1 = (await handlers.get(saveTweaks.name)!(
        { workspaceId: wsId, slug: created.slug, values: {} },
        { paseo: {} },
      )) as Record<string, unknown>;
      expect((await readWorkflowFromDir(created.directory)).state).toBe("drafting");
      expect(reasons.splice(0)).toEqual(["design"]);
      expect("workflowChanged" in tweakRes1).toBe(false);

      await handlers.get(saveTweaks.name)!(
        { workspaceId: wsId, slug: created.slug, values: {} },
        { paseo: {} },
      );
      expect(reasons.splice(0)).toEqual(["design:tweak"]);

      // Re-approve, then moveElement -> approved -> revising emits "design".
      await handlers.get(approveDesignRpc.name)!(
        { workspaceId: wsId, slug: created.slug, note: "Lock v3", requestId: "req-w3-approve-3" },
        { paseo: {} },
      );
      const srcBeforeMove = (await handlers.get(getArtboardSource.name)!(
        { workspaceId: wsId, slug: created.slug, artboardId: "board-1" },
        { paseo: {} },
      )) as { source: string };
      reasons.length = 0;
      const moveRes = (await handlers.get(moveElement.name)!(
        {
          workspaceId: wsId,
          slug: created.slug,
          artboardId: "board-1",
          dcId: "screen-title",
          style: { translate: "2px 4px" },
          expected: srcBeforeMove.source,
        },
        { paseo: {} },
      )) as Record<string, unknown>;
      expect((await readWorkflowFromDir(created.directory)).state).toBe("drafting");
      expect(reasons.splice(0)).toEqual(["design"]);
      expect("workflowChanged" in moveRes).toBe(false);

      // 2. P2 #3: Leading HTML comments before `<!doctype html>` or `<html>` are NOT double-wrapped.
      const commentedDoctypeDoc = [
        "<!-- agent-banner: screen v2 -->",
        "<!doctype html>",
        "<!-- comment between doctype and html -->",
        '<html lang="zh-CN"><head><meta charset="utf-8"><title>Commented Doc</title></head><body><h1 data-dc-id="board-title">Full Doc</h1></body></html>',
        "",
      ].join("\n");
      const savedCommented = (await handlers.get(saveArtboardContent.name)!(
        { workspaceId: wsId, slug: created.slug, artboardId: "board-1", mode: "html", html: commentedDoctypeDoc },
        { paseo: {} },
      )) as { html: string };
      expect(savedCommented.html).toBe(commentedDoctypeDoc);
      expect(await readFile(path.join(created.directory, "board-1.html"), "utf8")).toBe(commentedDoctypeDoc);

      const commentedHtmlOnlyDoc = "  <!-- top comment -->\n<html lang=\"en\"><body><p>No doctype</p></body></html>";
      const savedHtmlOnly = (await handlers.get(saveArtboardContent.name)!(
        { workspaceId: wsId, slug: created.slug, artboardId: "board-1", mode: "html", html: commentedHtmlOnlyDoc },
        { paseo: {} },
      )) as { html: string };
      expect(savedHtmlOnly.html).toBe(commentedHtmlOnlyDoc);

      // 3. P2 #1: discardRevision rolls back working directory cleanly when writeWorkflow fails inside .checkout-backup-* tx.
      const dDiscard = await createBlankDesignInLibrary({ title: "Discard Rollback", archetype: "ui" }, { env, links });
      const dDir = dDiscard.directory;
      const dBoardFile = path.join(dDir, "board-1.html");
      const approvedDiscard = await approveDesign(
        `pn:key:${dDiscard.key}`,
        dDiscard.slug,
        { requestId: "req-w3-discard-approve" },
        "2027-01-02T01:00:00.000Z",
        undefined,
        dDiscard.key,
        env,
      );
      expect(approvedDiscard.workflow.state).toBe("approved");
      await startRevision(`pn:key:${dDiscard.key}`, dDiscard.slug, "WIP change", "2027-01-02T01:05:00.000Z", dDiscard.key, env);
      const wipHtml = "<!doctype html><html><body><h1>Uncommitted WIP Revision</h1></body></html>";
      await writeFile(dBoardFile, wipHtml, "utf8");
      await writeFile(path.join(dDir, "wip-extra.html"), "<!doctype html><p>extra</p>", "utf8");

      let sawBackupDirDuringWrite = false;
      await expect(
        discardRevision(
          `pn:key:${dDiscard.key}`,
          dDiscard.slug,
          {
            requestId: "req-w3-discard-fail",
            writeWorkflow: async () => {
              const entries = await readdir(dDir);
              sawBackupDirDuringWrite = entries.some((name) => name.startsWith(".checkout-backup-"));
              throw new Error("SIMULATED_DISCARD_WORKFLOW_WRITE_FAIL");
            },
          },
          "2027-01-02T01:10:00.000Z",
          undefined,
          dDiscard.key,
          env,
        ),
      ).rejects.toThrow("SIMULATED_DISCARD_WORKFLOW_WRITE_FAIL");

      expect(sawBackupDirDuringWrite).toBe(true);
      expect(await readFile(dBoardFile, "utf8")).toBe(wipHtml);
      expect(await readFile(path.join(dDir, "wip-extra.html"), "utf8")).toBe("<!doctype html><p>extra</p>");
      expect((await readWorkflowFromDir(dDir)).state).toBe("drafting");
      expect((await readdir(dDir)).some((name) => name.startsWith(".checkout-backup-"))).toBe(false);

      // 4. P1 #4: addArtboard & renameLibraryDesign share withDesignDirLock without reentrant deadlock.
      const dLock = await createBlankDesignInLibrary({ title: "Unified Lock Test", archetype: "ui" }, { env, links });
      await approveDesign(
        `pn:key:${dLock.key}`,
        dLock.slug,
        { requestId: "req-w3-lock-approve" },
        "2027-01-02T01:20:00.000Z",
        undefined,
        dLock.key,
        env,
      );
      await writeFile(path.join(dLock.directory, "ref-1.html"), "<!doctype html><h1>Ref</h1>", "utf8");
      await addArtboard(
        `pn:key:${dLock.key}`,
        dLock.slug,
        { id: "ref-1", title: "Ref 1", file: "ref-1.html", width: 1200 },
        undefined,
        dLock.key,
        env,
      );
      expect((await readWorkflowFromDir(dLock.directory)).state).toBe("drafting");
      expect((await readWorkflowFromDir(dLock.directory)).activeBaseline).toBe("v1.0");
      const renamed = await renameLibraryDesign(dLock.key, dLock.slug, "Unified Lock Renamed", env);
      expect(renamed.title).toBe("Unified Lock Renamed");

      // 5. P1 #5: loadLocaleFromDisk opens SQLite read-only without running DDL/migrations.
      const rwDb = openUnifiedDb(dataRoot, env);
      rwDb.exec("ALTER TABLE design_records ADD COLUMN pool_id TEXT");
      rwDb.prepare(
        "INSERT OR REPLACE INTO design_records (id, design_key, slug, pool_id, updated_at) VALUES ('dsn-ro/probe', 'dsn-ro', 'probe', 'pool:untouched', ?)",
      ).run("2027-01-02T00:00:00.000Z");
      await loadLocaleFromDisk({ home, env, defaultSetting: "zh-CN" });
      const rowAfterLocale = rwDb
        .prepare("SELECT pool_id FROM design_records WHERE id = 'dsn-ro/probe'")
        .get() as { pool_id: string | null } | undefined;
      expect(rowAfterLocale?.pool_id).toBe("pool:untouched");
      // Also verify read-only doctor flags the injected retired column without migrating it.
      const doctorWithRetired = runDataDoctor(env);
      expect(doctorWithRetired.checks.find(c => c.id === "design-records-schema-clean")?.status).toBe("fail");
    } finally {
      if (prevHome === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = prevHome;
    }
  });
});
