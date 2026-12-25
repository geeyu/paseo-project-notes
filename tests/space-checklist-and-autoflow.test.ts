import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AGENT_META_KEYS,
  TURN_DIGEST_TIMELINE_KIND,
  WORKSPACE_META_KEYS,
} from "../shared/space-checklist";
import { t as i18nT } from "../shared/i18n";
import { INBOX_PROJECT_ID } from "../shared/schema";
import { AdminService } from "../server/admin-service";
import * as canvasStore from "../server/canvas/store";
import { DesignStatusService } from "../server/design-status";
import { LaunchService } from "../server/launch";
import { LinkStore } from "../server/links";
import { StateReconciler } from "../server/reconciler";
import { SpaceInboxService } from "../server/space-inbox";
import { WorkspaceStateBus } from "../server/state-bus";
import { BoardStore } from "../server/store";
import { TaxonomyStore, applyTaxonomyOperation } from "../server/taxonomy";

const cleanupDirs: string[] = [];
const openStores: BoardStore[] = [];

async function makeEnv() {
  const dir = await mkdtemp(path.join(tmpdir(), "pn-autoflow-"));
  cleanupDirs.push(dir);
  const env = { ...process.env, PASEO_HOME: dir };
  const pluginData = path.join(dir, "plugin-data", "paseo-project-notes");
  const boards = new BoardStore(path.join(pluginData, "boards"));
  openStores.push(boards);
  const taxonomy = new TaxonomyStore(pluginData);
  const links = new LinkStore({ env });
  const stateBus = new WorkspaceStateBus();
  const launches = new LaunchService(
    boards,
    { list: async () => [] } as never,
    path.join(pluginData, "launches"),
    { links },
  );
  const designs = new DesignStatusService({
    root: () => path.join(pluginData, "designs"),
    noteLaunchRecords: async () => (await launches.records()).records,
    links,
  });
  return { dir, env, pluginData, boards, taxonomy, links, stateBus, launches, designs };
}

afterEach(async () => {
  while (openStores.length) openStores.pop()!.close();
  while (cleanupDirs.length) {
    const dir = cleanupDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("Notion × Paseo Autoflow & Space Inbox Invariants", () => {
  describe("LinkStore space_project helpers", () => {
    it("sets, replaces, unbinds, and indexes space_project edges", async () => {
      const { links } = await makeEnv();
      expect(await links.spaceProjectOf("wks_a")).toBeNull();

      await links.setSpaceProject("wks_a", "pool:one");
      await links.setSpaceProject("wks_b", "pool:one");
      expect(await links.spaceProjectOf("wks_a")).toBe("pool:one");

      let idx = await links.snapshotIndex();
      expect(idx.projectBySpace.get("wks_a")).toBe("pool:one");
      expect(idx.spacesByProject.get("pool:one")?.sort()).toEqual(["wks_a", "wks_b"]);

      // Replacing replaces old project edge cleanly.
      await links.setSpaceProject("wks_a", "pool:two");
      idx = await links.snapshotIndex();
      expect(idx.projectBySpace.get("wks_a")).toBe("pool:two");
      expect(idx.spacesByProject.get("pool:one")).toEqual(["wks_b"]);
      expect(idx.spacesByProject.get("pool:two")).toEqual(["wks_a"]);

      // Setting null unbinds.
      await links.setSpaceProject("wks_a", null);
      expect(await links.spaceProjectOf("wks_a")).toBeNull();
      idx = await links.snapshotIndex();
      expect(idx.projectBySpace.has("wks_a")).toBe(false);
      expect(idx.spacesByProject.get("pool:two")).toBeUndefined();
    });
  });

  describe("BoardStore unified WorkNode hierarchy & autoflow metadata", () => {
    it("persists infinite-depth parentId trees, enforces parent integrity, normalizes legacy ideas to inbox WorkNodes, and retains autoflow fields across reopen", async () => {
      const { boards, pluginData } = await makeEnv();
      const projectId = "prj_tree";
      const invalidParent = i18nT("serverStore.invalidParent") || "Invalid parent task";

      // Rejects missing parentId on create.
      await expect(
        boards.write({
          projectId,
          requestId: "tree-bad-parent-01",
          operation: {
            type: "create",
            fields: {
              kind: "task",
              title: "Orphan attempt",
              body: "",
              status: "todo",
              priority: "normal",
              pinned: false,
              parentId: "00000000-0000-4000-8000-000000000099",
            },
          },
        }),
      ).rejects.toThrow(invalidParent);

      // Create root + nested child with autoflow metadata.
      const root = await boards.write({
        projectId,
        requestId: "tree-create-root-01",
        operation: {
          type: "create",
          fields: {
            kind: "task",
            title: "Root WorkNode",
            body: "body",
            status: "doing",
            priority: "high",
            pinned: false,
            lockedFields: ["title"],
            lastActor: "reconciler",
            autoSummary: "Initial root summary",
            lastAutoTransition: {
              from: "todo",
              to: "doing",
              at: "2026-12-25T10:00:00.000Z",
              reason: "Auto moved",
            },
            reconcileCursor: {
              turnId: "turn-9",
              headCommit: "1234567",
              at: "2026-12-25T10:00:00.000Z",
            },
          },
        },
      });
      const child = await boards.write({
        projectId,
        requestId: "tree-create-child-02",
        operation: {
          type: "create",
          fields: {
            kind: "task",
            title: "Child WorkNode",
            body: "",
            status: "todo",
            priority: "normal",
            pinned: false,
            parentId: root.itemId,
          },
        },
      });
      // Legacy `kind: "idea"` is transparently normalized into a WorkNode (`kind: "task", status: "inbox"`).
      const idea = await boards.write({
        projectId,
        requestId: "tree-create-idea-03",
        operation: {
          type: "create",
          fields: {
            kind: "idea",
            title: "Captured Inbox Idea",
            body: "Quick note",
            status: "todo",
            priority: "normal",
            pinned: false,
          },
        },
      });

      expect(child.board.items.find(i => i.id === child.itemId)?.parentId).toBe(root.itemId);
      expect(idea.board.items.find(i => i.id === idea.itemId)).toMatchObject({ kind: "task", status: "inbox" });

      // Rejects self-parenting and cycle updates.
      await expect(
        boards.write({
          projectId,
          requestId: "tree-self-cycle-04",
          operation: { type: "update", id: root.itemId, expectedRevision: 1, fields: { parentId: child.itemId } },
        }),
      ).rejects.toThrow(invalidParent);

      // Reopen fresh BoardStore and confirm SQLite persistence preserves hierarchy and autoflow fields.
      boards.close();
      const reopened = new BoardStore(path.join(pluginData, "boards"));
      openStores.push(reopened);
      const snap = await reopened.read(projectId);
      const loadedRoot = snap.items.find(i => i.id === root.itemId)!;
      const loadedChild = snap.items.find(i => i.id === child.itemId)!;
      expect(loadedRoot).toMatchObject({
        parentId: null,
        lockedFields: ["title"],
        lastActor: "reconciler",
        autoSummary: "Initial root summary",
        lastAutoTransition: { from: "todo", to: "doing" },
        reconcileCursor: { turnId: "turn-9", headCommit: "1234567" },
      });
      expect(loadedChild.parentId).toBe(root.itemId);
      expect((await reopened.getItem(child.itemId))?.item.parentId).toBe(root.itemId);
    });
  });

  describe("StateReconciler autoflow without legacy checklist pollution", () => {
    it("keeps board clean on automatic unbound turns, syncs workspace TASK_STATS & SUMMARY_DIGEST, and appends idempotent turn-digest card", async () => {
      const { env, boards, taxonomy, links, stateBus } = await makeEnv();
      const wsMeta: Record<string, unknown> = {};
      const agentMeta: Record<string, unknown> = {};
      const appendSpy = vi.fn(async (_item: unknown) => ({ seq: 1, epoch: "e1" }));

      const fakePaseo = {
        workspaces: {
          list: async () => ({
            entries: [{ id: "wks_free", workspaceDirectory: "/tmp/repo-a", projectId: "prj_a" }],
          }),
          ref: () => ({
            setMetadata: async (patch: Record<string, unknown>) => {
              Object.assign(wsMeta, patch);
            },
          }),
        },
        agents: {
          list: async () => ({
            entries: [{ agent: { id: "ag_1", workspaceId: "wks_free", metadata: agentMeta } }],
          }),
          ref: () => ({
            current: () => ({ id: "ag_1", metadata: agentMeta }),
            timeline: {
              refetch: async () => ({ entries: [{ item: { type: "user_message", text: "Refactor auth middleware" } }] }),
              append: appendSpy,
            },
            setMetadata: async (patch: Record<string, unknown>) => {
              Object.assign(agentMeta, patch);
            },
          }),
        },
      } as never;

      const reconciler = new StateReconciler({
        boards,
        taxonomy,
        links,
        stateBus,
        env,
        debounceMs: 0,
        probeGit: async () => ({
          branch: "feat/auth",
          headCommit: "aa11bb22",
          changedFiles: 3,
          changedPaths: ["src/auth.ts", "src/token.ts", "tests/auth.test.ts"],
          repoName: "repo-a",
        }),
        planWithLlm: async () => ({
          shouldRegisterTask: true, // On automatic turn (non-manual), board stays clean without auto-spam cards!
          summaryText: "Extracted JWT verification and added unit tests",
          taskCreate: {
            title: "Refactor auth middleware",
            workType: "requirement" as const,
            priority: "normal" as const,
            summary: "Extracted JWT verification and added unit tests",
            snapshot: {
              nextSteps: ["Add integration test for expired token", "Update API docs"],
            },
          },
          taskUpdates: [],
          designUpdates: [],
        }),
      });

      await reconciler.reconcileWorkspace({
        workspaceId: "wks_free",
        agentId: "ag_1",
        turnId: "turn-100",
        paseo: fakePaseo,
      });

      // Automatic turn leaves board clean (0 spam tasks).
      expect((await boards.readAll()).flatMap(b => b.items)).toHaveLength(0);

      // Workspace metadata synced directly with SUMMARY_DIGEST and TASK_STATS (zero CHECKLIST_STATS writes).
      expect(wsMeta[WORKSPACE_META_KEYS.CHECKLIST_STATS]).toBeUndefined();
      expect(wsMeta[WORKSPACE_META_KEYS.TASK_STATS]).toMatchObject({ active: 0, doing: 0, done: 0, designs: 0 });
      expect(wsMeta[WORKSPACE_META_KEYS.SUMMARY_DIGEST]).toMatchObject({
        text: "Extracted JWT verification and added unit tests",
        turnId: "turn-100",
        headCommit: "aa11bb22",
      });

      // Timeline digest card appended once with Paseo protocol required fields.
      expect(appendSpy).toHaveBeenCalledTimes(1);
      expect(appendSpy.mock.calls[0]![0]).toMatchObject({
        type: "plugin",
        id: "turn-digest:turn-100",
        kind: TURN_DIGEST_TIMELINE_KIND,
        version: 1,
        data: {
          turnId: "turn-100",
          summary: "Extracted JWT verification and added unit tests",
          headCommit: "aa11bb22",
        },
      });
      expect(agentMeta[AGENT_META_KEYS.LAST_DIGEST_TURN]).toBe("turn-100");

      // Re-running with the same turnId MUST NOT duplicate timeline.append.
      await reconciler.reconcileWorkspace({
        workspaceId: "wks_free",
        agentId: "ag_1",
        turnId: "turn-100",
        paseo: fakePaseo,
      });
      expect(appendSpy).toHaveBeenCalledTimes(1);

      // Manual trigger (`trigger: "manual"`) DOES create the real WorkNode task and updates TASK_STATS.
      const manual = await reconciler.reconcileWorkspace({
        workspaceId: "wks_free",
        agentId: "ag_1",
        trigger: "manual",
        paseo: fakePaseo,
      });
      expect(manual.aiStatus).toBe("applied");
      expect(manual.changedCount).toBe(1);
      expect((await boards.read(INBOX_PROJECT_ID)).items).toHaveLength(1);
      expect(wsMeta[WORKSPACE_META_KEYS.TASK_STATS]).toMatchObject({ active: 1, doing: 1, done: 0 });
    });

    it("does not bulk-flip unrelated todo cards, records autoSummary/lastAutoTransition on targeted flip, and supports 1-click undoTaskTransition", async () => {
      const { env, boards, taxonomy, links, stateBus } = await makeEnv();

      const tA = await boards.write({
        projectId: INBOX_PROJECT_ID,
        requestId: "todo-a-0001",
        operation: {
          type: "create",
          fields: { kind: "task", title: "Billing invoice export", body: "", status: "todo", priority: "normal", pinned: false },
        },
      });
      const tB = await boards.write({
        projectId: INBOX_PROJECT_ID,
        requestId: "todo-b-0002",
        operation: {
          type: "create",
          fields: { kind: "task", title: "Dark mode theme tokens", body: "", status: "todo", priority: "normal", pinned: false },
        },
      });
      await links.link({ relation: "space_task", fromType: "space", fromId: "wks_multi", toType: "task", toId: tA.itemId });
      await links.link({ relation: "space_task", fromType: "space", fromId: "wks_multi", toType: "task", toId: tB.itemId });

      const fakePaseoMulti = {
        workspaces: { list: async () => ({ entries: [{ id: "wks_multi", workspaceDirectory: "/tmp/repo-m" }] }) },
        agents: { list: async () => ({ entries: [] }) },
      } as never;

      const multiRec = new StateReconciler({
        boards,
        taxonomy,
        links,
        stateBus,
        env,
        debounceMs: 0,
        probeGit: async () => ({
          branch: "main",
          headCommit: "11223344",
          changedFiles: 2,
          changedPaths: ["README.md", "package.json"],
          repoName: "repo-m",
        }),
      });
      await multiRec.reconcileWorkspace({ workspaceId: "wks_multi", paseo: fakePaseoMulti });
      const snapAfterGeneric = await boards.read(INBOX_PROJECT_ID);
      expect(snapAfterGeneric.items.find(i => i.id === tA.itemId)?.status).toBe("todo");
      expect(snapAfterGeneric.items.find(i => i.id === tB.itemId)?.status).toBe("todo");

      // Evidence uniquely matches tA ("billing/invoice.ts") -> ONLY tA moves to doing, tB remains todo!
      const targetedRec = new StateReconciler({
        boards,
        taxonomy,
        links,
        stateBus,
        env,
        debounceMs: 0,
        probeGit: async () => ({
          branch: "feat/billing-invoice",
          headCommit: "55667788",
          changedFiles: 2,
          changedPaths: ["src/billing/invoice.ts", "tests/billing.test.ts"],
          repoName: "repo-m",
        }),
      });
      await targetedRec.reconcileWorkspace({ workspaceId: "wks_multi", turnId: "turn-202", paseo: fakePaseoMulti });
      const snapAfterTargeted = await boards.read(INBOX_PROJECT_ID);
      const updatedA = snapAfterTargeted.items.find(i => i.id === tA.itemId)!;
      const unchangedB = snapAfterTargeted.items.find(i => i.id === tB.itemId)!;
      expect(updatedA.status).toBe("doing");
      expect(updatedA.lastActor).toBe("reconciler");
      expect(updatedA.autoSummary).toBeTruthy();
      expect(updatedA.lastAutoTransition).toMatchObject({ from: "todo", to: "doing" });
      expect(updatedA.reconcileCursor).toMatchObject({ turnId: "turn-202", headCommit: "55667788" });
      expect(unchangedB.status).toBe("todo");

      // undoTaskTransition restores `todo`, clears lastAutoTransition, locks `status`, sets lastActor='user', and emits board event.
      const busEvents: string[] = [];
      const off = stateBus.subscribe("wks_multi", e => busEvents.push(`${e.workspaceId}:${e.reason}`));
      const undone = await targetedRec.undoTaskTransition({ projectId: INBOX_PROJECT_ID, itemId: tA.itemId });
      off();
      expect(undone).toEqual({ ok: true, restoredStatus: "todo" });
      expect(busEvents).toContain("wks_multi:board");

      const afterUndo = (await boards.read(INBOX_PROJECT_ID)).items.find(i => i.id === tA.itemId)!;
      expect(afterUndo.status).toBe("todo");
      expect(afterUndo.lastAutoTransition).toBeNull();
      expect(afterUndo.lockedFields).toContain("status");
      expect(afterUndo.lastActor).toBe("user");

      await expect(
        targetedRec.undoTaskTransition({ projectId: INBOX_PROJECT_ID, itemId: tA.itemId }),
      ).rejects.toThrow(/no automatic/i);

      // Re-running reconciler respects the new `status` lock and keeps tA at `todo`.
      await targetedRec.reconcileWorkspace({ workspaceId: "wks_multi", turnId: "turn-203", paseo: fakePaseoMulti });
      const afterRelock = (await boards.read(INBOX_PROJECT_ID)).items.find(i => i.id === tA.itemId)!;
      expect(afterRelock.status).toBe("todo");
    });

    it("never synthesizes regex garbage on manual trigger when LLM is unavailable", async () => {
      const { env, boards, taxonomy, links, stateBus } = await makeEnv();
      const reconciler = new StateReconciler({
        boards,
        taxonomy,
        links,
        stateBus,
        env,
        debounceMs: 0,
        probeGit: async () => null,
      });
      const fakePaseo = {
        workspaces: { list: async () => ({ entries: [{ id: "wks_chat_only", title: "Planning Chat" }] }) },
        agents: {
          list: async () => ({
            entries: [{ agent: { id: "ag_plan", workspaceId: "wks_chat_only", status: "idle", updatedAt: "2026-12-25T10:00:00.000Z" } }],
          }),
          ref: () => ({
            timeline: {
              refetch: async () => ({
                entries: [
                  { item: { type: "user_message", text: "Help me review our cache invalidation plan" } },
                  { item: { type: "assistant_message", text: "- Step 1 audit Redis TTL keys\n- Step 2 add version prefix" } },
                ],
              }),
            },
          }),
        },
      } as never;

      const report = await reconciler.reconcileWorkspace({
        workspaceId: "wks_chat_only",
        trigger: "manual",
        paseo: fakePaseo,
      });
      expect(report.aiStatus).toBe("unavailable");
      expect(report.error).toBeTruthy();
      expect(report.changedCount).toBe(0);
      expect((await boards.readAll()).flatMap(b => b.items)).toEqual([]);
    });
  });

  describe("SpaceInboxService unified task tree, bidirectional designs & strict blocking needsYou", () => {
    it("returns full task tree metadata (parentId/autoSummary/snapshot/designRefs), bidirectional design taskIds, deduplicated blocking needsYou, and exact pool/workspace filtering", async () => {
      const { env, boards, taxonomy, links, launches, designs, stateBus } = await makeEnv();

      const tax1 = await taxonomy.write(0, current =>
        applyTaxonomyOperation(current, { type: "pool.create", name: "Core API", color: "blue" }),
      );
      const tax2 = await taxonomy.write(tax1.revision, current =>
        applyTaxonomyOperation(current, { type: "pool.create", name: "Web Studio", color: "green" }),
      );
      const poolCore = tax2.pools[0]!.id;
      const poolWeb = tax2.pools[1]!.id;

      const inbox = new SpaceInboxService({ boards, taxonomy, links, launches, designs, env });

      // 1. Only idle/unread agents -> needsYou MUST be strictly empty (zero false noise).
      const idlePaseo = {
        workspaces: {
          list: async () => ({
            entries: [{ id: "wks_idle", title: "Quiet Chat", activityAt: "2026-12-25T10:00:00.000Z" }],
          }),
        },
        agents: {
          list: async () => ({
            entries: [{
              agent: {
                id: "ag_idle",
                workspaceId: "wks_idle",
                title: "Idle Helper",
                status: "idle",
                attentionReason: "unread",
                pendingPermissions: [],
                updatedAt: "2026-12-25T10:00:00.000Z",
              },
            }],
          }),
        },
      };
      const quietSnap = await inbox.read({}, idlePaseo);
      expect(quietSnap.needsYou).toEqual([]);
      expect(quietSnap.totals.needsYouCount).toBe(0);
      expect(quietSnap.spaces).toHaveLength(1);
      expect(quietSnap.spaces[0]!.items).toEqual([]);

      // 2. Populate hierarchical tasks, bidirectional designs, and blocking signals.
      await links.setSpaceProject("wks_web", poolWeb);

      const coreParent = await boards.write({
        projectId: INBOX_PROJECT_ID,
        requestId: "inbox-task-core-parent",
        operation: {
          type: "create",
          fields: {
            kind: "task",
            title: "Query optimizer",
            body: "Parent plan",
            status: "doing",
            priority: "high",
            pinned: false,
            poolId: poolCore,
            lastActor: "reconciler",
            autoSummary: "Indexed hot table",
            snapshot: {
              updatedAt: "2026-12-25T11:00:00.000Z",
              goal: "Cut p99 latency under 20ms",
              headCommit: "abc9999",
              completed: ["Added covering index"],
              nextSteps: ["Run load test"],
              source: "reconciler",
            },
            lastAutoTransition: { from: "todo", to: "doing", at: "2026-12-25T11:00:00.000Z", reason: "git changes" },
          },
        },
      });
      const coreSubtask = await boards.write({
        projectId: INBOX_PROJECT_ID,
        requestId: "inbox-task-core-sub",
        operation: {
          type: "create",
          fields: {
            kind: "task",
            title: "Verify slow query logs",
            body: "",
            status: "todo",
            priority: "normal",
            pinned: false,
            parentId: coreParent.itemId,
            poolId: poolCore,
          },
        },
      });
      const webTask = await boards.write({
        projectId: INBOX_PROJECT_ID,
        requestId: "inbox-task-web-2",
        operation: {
          type: "create",
          fields: {
            kind: "task",
            title: "Landing page polish",
            body: "",
            status: "todo",
            priority: "normal",
            pinned: false,
            poolId: poolWeb,
          },
        },
      });
      await links.link({ relation: "space_task", fromType: "space", fromId: "wks_core", toType: "task", toId: coreParent.itemId });
      await links.link({ relation: "space_task", fromType: "space", fromId: "wks_core", toType: "task", toId: coreSubtask.itemId });
      await links.link({ relation: "space_task", fromType: "space", fromId: "wks_web", toType: "task", toId: webTask.itemId });

      // Design in `in_review` with 1 open decision linked to webTask & wks_web.
      const admin = new AdminService({ env, boards, taxonomy, links, stateBus });
      const reviewDesign = await admin.createDesign({
        slug: "web-nav",
        title: "Web Navigation",
        archetype: "ui",
        artboards: [{ id: "nav", title: "Nav", width: 1440 }],
        workspaceId: "wks_web",
        projectId: poolWeb,
        taskIds: [webTask.itemId],
        bindCurrentSpace: true,
      });
      await admin.mutateDesign({
        op: "add_decision",
        designId: reviewDesign.designId,
        id: "d-nav01",
        title: "Sidebar width",
        options: [{ id: "w240", label: "240px", recommended: true }, { id: "w280", label: "280px" }],
      });
      await admin.transitionDesign({ designId: reviewDesign.designId, action: "submit_review" });

      // Design with needsDevSync=true linked to coreParent & wks_core.
      const syncDesign = await admin.createDesign({
        slug: "api-flow",
        title: "API Flow",
        archetype: "diagram",
        artboards: [{ id: "seq", title: "Seq", width: 1440 }],
        workspaceId: "wks_core",
        projectId: poolCore,
        bindCurrentSpace: true,
      });
      await links.link({ relation: "design_task", fromType: "design", fromId: syncDesign.designId, toType: "task", toId: coreParent.itemId, role: "primary" });
      await admin.transitionDesign({ designId: syncDesign.designId, action: "submit_review" });
      await canvasStore.approveDesign(
        syncDesign.directory,
        "api-flow",
        { requestId: "approve-api-flow-01", note: "Approved baseline v1.0" },
        "2026-12-25T11:02:00.000Z",
        async () => ({ commit: "abc0001" }),
        syncDesign.key,
        env,
      );
      const launchesDir = path.join(env.PASEO_HOME, "plugin-data", "paseo-project-notes", "launches");
      await mkdir(launchesDir, { recursive: true });
      await writeFile(
        path.join(launchesDir, "launch-dev-core.json"),
        JSON.stringify({
          launchId: "launch-dev-core",
          stage: "started",
          workspaceId: "wks_core",
          agentId: "ag_dev_core",
          error: null,
          inputHash: "h-dev-core",
          itemId: coreParent.itemId,
          sourceProjectId: INBOX_PROJECT_ID,
          createdAt: "2026-12-25T11:05:00.000Z",
          archivedAt: null,
        }),
      );

      const busyPaseo = {
        workspaces: {
          list: async () => ({
            entries: [
              {
                id: "wks_core",
                title: "Core Space",
                metadata: {
                  [WORKSPACE_META_KEYS.POOL_ID]: poolCore,
                  [WORKSPACE_META_KEYS.SUMMARY_DIGEST]: {
                    text: "Optimized query latency by 40%",
                    headCommit: "abc9999",
                    at: "2026-12-25T12:00:00.000Z",
                  },
                },
                activityAt: "2026-12-25T12:00:00.000Z",
              },
              {
                id: "wks_web",
                title: "Web Space",
                activityAt: "2026-12-25T11:30:00.000Z",
              },
            ],
          }),
        },
        agents: {
          list: async () => ({
            entries: [
              {
                agent: {
                  id: "ag_dev_core",
                  workspaceId: "wks_core",
                  title: "Core Dev Agent",
                  status: "waiting_permission",
                  pendingPermissions: [{ id: "p1" }, { id: "p2" }],
                  updatedAt: "2026-12-25T12:01:00.000Z",
                },
              },
              {
                agent: {
                  id: "ag_web_err",
                  workspaceId: "wks_web",
                  title: "Web Builder",
                  status: "error",
                  updatedAt: "2026-12-25T11:55:00.000Z",
                },
              },
            ],
          }),
        },
      };

      const full = await inbox.read({}, busyPaseo);
      // Max 1 blocker chip per design: `web-nav` merges open decision + in_review into a single `decision` chip.
      expect(full.needsYou.map(n => n.kind)).toEqual(["permission", "error", "decision", "dev_sync"]);
      expect(full.needsYou[0]).toMatchObject({ kind: "permission", agentId: "ag_dev_core", count: 2, poolId: poolCore });
      expect(full.needsYou[1]).toMatchObject({ kind: "error", agentId: "ag_web_err", poolId: poolWeb });
      expect(full.needsYou[2]).toMatchObject({ kind: "decision", designSlug: "web-nav", count: 1, poolId: poolWeb });
      expect(full.needsYou[3]).toMatchObject({ kind: "dev_sync", designSlug: "api-flow", poolId: poolCore });

      const coreSpace = full.spaces.find(s => s.workspaceId === "wks_core")!;
      expect(coreSpace).toMatchObject({
        title: "Core Space",
        poolId: poolCore,
        poolName: "Core API",
        checklistOpen: 0,
        checklistDone: 0,
        checklistSuggested: 0,
        items: [],
        attention: "permission",
        summaryDigest: { text: "Optimized query latency by 40%", headCommit: "abc9999" },
      });

      // Full task tree fields + bidirectional designRefs & design.taskIds.
      const coreParentEntry = coreSpace.linkedTasks.find(t => t.itemId === coreParent.itemId)!;
      const coreSubEntry = coreSpace.linkedTasks.find(t => t.itemId === coreSubtask.itemId)!;
      expect(coreParentEntry).toMatchObject({
        itemId: coreParent.itemId,
        parentId: null,
        autoSummary: "Indexed hot table",
        lastActor: "reconciler",
        hasUndo: true,
        snapshot: { goal: "Cut p99 latency under 20ms", headCommit: "abc9999" },
        designRefs: [syncDesign.designId],
      });
      expect(coreSubEntry).toMatchObject({
        itemId: coreSubtask.itemId,
        parentId: coreParent.itemId,
        status: "todo",
      });
      expect(coreSpace.linkedDesigns[0]).toMatchObject({
        slug: "api-flow",
        needsDevSync: true,
        taskIds: [coreParent.itemId],
      });

      const webSpace = full.spaces.find(s => s.workspaceId === "wks_web")!;
      expect(webSpace.linkedTasks[0]?.designRefs).toEqual([reviewDesign.designId]);
      expect(webSpace.linkedDesigns[0]?.taskIds).toEqual([webTask.itemId]);

      expect(full.totals).toMatchObject({
        needsYouCount: 4,
        activeSpaces: 2,
        activeTasks: 3,
        activeSpacesWithChecklist: 0,
        openChecklistItems: 0,
        todoTasks: 2,
        doingTasks: 1,
        doneTasks: 0,
      });

      // Pool filter narrows spaces, needsYou, and totals strictly to poolWeb.
      const webOnly = await inbox.read({ poolId: poolWeb }, busyPaseo);
      expect(webOnly.spaces.map(s => s.workspaceId)).toEqual(["wks_web"]);
      expect(webOnly.needsYou.map(n => n.kind)).toEqual(["error", "decision"]);
      expect(webOnly.totals).toMatchObject({
        needsYouCount: 2,
        activeSpaces: 1,
        activeTasks: 1,
        todoTasks: 1,
        doingTasks: 0,
        doneTasks: 0,
      });

      // Workspace filter focuses a single Space.
      const coreOnly = await inbox.read({ workspaceId: "wks_core" }, busyPaseo);
      expect(coreOnly.spaces.map(s => s.workspaceId)).toEqual(["wks_core"]);
      expect(coreOnly.needsYou.map(n => n.kind)).toEqual(["permission", "dev_sync"]);
    });
  });
});
