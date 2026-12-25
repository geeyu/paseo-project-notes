import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AGENT_META_KEYS,
  TURN_DIGEST_TIMELINE_KIND,
  WORKSPACE_META_KEYS,
} from "../shared/space-checklist";
import { INBOX_PROJECT_ID } from "../shared/schema";
import { AdminService } from "../server/admin-service";
import * as canvasStore from "../server/canvas/store";
import { DesignStatusService } from "../server/design-status";
import { LaunchService } from "../server/launch";
import { LinkStore } from "../server/links";
import { StateReconciler } from "../server/reconciler";
import { SpaceChecklistStore, safeWorkspaceFileName } from "../server/space-checklist";
import { SpaceInboxService } from "../server/space-inbox";
import { WorkspaceStateBus } from "../server/state-bus";
import { BoardStore } from "../server/store";
import { TaxonomyStore, applyTaxonomyOperation } from "../server/taxonomy";

const cleanupDirs: string[] = [];

async function makeEnv() {
  const dir = await mkdtemp(path.join(tmpdir(), "pn-zero-burden-"));
  cleanupDirs.push(dir);
  const env = { ...process.env, PASEO_HOME: dir };
  const pluginData = path.join(dir, "plugin-data", "paseo-project-notes");
  const boards = new BoardStore(path.join(pluginData, "boards"));
  const taxonomy = new TaxonomyStore(pluginData);
  const links = new LinkStore({ env });
  const stateBus = new WorkspaceStateBus();
  const checklists = new SpaceChecklistStore({ env, boards, links, stateBus });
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
  return { dir, env, pluginData, boards, taxonomy, links, stateBus, checklists, launches, designs };
}

afterEach(async () => {
  while (cleanupDirs.length) {
    const dir = cleanupDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("Zero-Burden Flow Slice 1", () => {
  describe("SpaceChecklistStore", () => {
    it("supports CRUD, human lock protection, accept/dismiss, clear_done, and 60-item eviction", async () => {
      const { checklists, stateBus } = await makeEnv();
      const events: string[] = [];
      const off = stateBus.subscribe("wks_1", e => events.push(`${e.workspaceId}:${e.reason}`));

      // Default add from user sets locked=true.
      const added1 = await checklists.mutate({
        workspaceId: "wks_1",
        op: { type: "add", text: "Verify OAuth callback" },
      });
      expect(added1.file.revision).toBe(1);
      expect(added1.file.items).toHaveLength(1);
      expect(added1.file.items[0]).toMatchObject({
        text: "Verify OAuth callback",
        done: false,
        locked: true,
        source: "user",
        kind: "item",
      });
      expect(added1.stats).toMatchObject({ open: 1, done: 0, suggested: 0 });

      // Unlocked agent item can be auto-completed by reconciler, while locked user item is strictly protected.
      const addedAgent = await checklists.mutate({
        workspaceId: "wks_1",
        expectedRevision: 1,
        op: { type: "add", text: "Run unit test suite", source: "agent" },
      });
      const userId = added1.file.items[0]!.id;
      const agentId = addedAgent.file.items[1]!.id;
      expect(addedAgent.file.items[1]!.locked).toBe(false);

      // Reconciler tries to match both items and append 8 suggestions (including duplicate).
      const upserted = await checklists.upsertFromReconciler({
        workspaceId: "wks_1",
        turnId: "turn-1",
        headCommit: "abc1234",
        summaryText: "Implemented token refresh and ran unit tests",
        completedMatches: ["Verify OAuth callback", "Run unit test suite"],
        suggestedTexts: [
          "Verify OAuth callback", // duplicate of existing item -> skipped
          "Check rate limiting",
          "check rate limiting", // case-insensitive duplicate -> skipped
          "Add retry backoff",
          "Update README",
          "Audit error logs",
          "Test mobile Safari",
          "Verify webhook signature",
          "Overflow 7th suggestion", // capped at 6 suggested items
        ],
      });
      expect(upserted.changed).toBe(true);
      expect(upserted.file.summaryDigest).toMatchObject({
        text: "Implemented token refresh and ran unit tests",
        turnId: "turn-1",
        headCommit: "abc1234",
      });
      // Human locked item was NOT touched; unlocked agent item WAS auto-checked.
      expect(upserted.file.items.find(i => i.id === userId)?.done).toBe(false);
      expect(upserted.file.items.find(i => i.id === agentId)?.done).toBe(true);
      const suggested = upserted.file.items.filter(i => i.kind === "suggested");
      expect(suggested).toHaveLength(6);
      expect(suggested.every(i => !i.locked && i.source === "reconciler")).toBe(true);
      expect(suggested.map(i => i.text)).not.toContain("Overflow 7th suggestion");

      // Accept first suggested -> becomes locked item; dismiss second suggested -> removed; dismiss non-suggested -> throws.
      const accepted = await checklists.mutate({
        workspaceId: "wks_1",
        op: { type: "accept", id: suggested[0]!.id },
      });
      expect(accepted.file.items.find(i => i.id === suggested[0]!.id)).toMatchObject({
        kind: "item",
        locked: true,
      });
      const dismissed = await checklists.mutate({
        workspaceId: "wks_1",
        op: { type: "dismiss", id: suggested[1]!.id },
      });
      expect(dismissed.file.items.find(i => i.id === suggested[1]!.id)).toBeUndefined();
      await expect(
        checklists.mutate({ workspaceId: "wks_1", op: { type: "dismiss", id: userId } }),
      ).rejects.toThrow(/suggested/i);

      // Edit + toggle lock the item; clear_done removes completed items; remove deletes target.
      const edited = await checklists.mutate({
        workspaceId: "wks_1",
        op: { type: "edit", id: userId, text: "Verify OAuth callback + PKCE" },
      });
      expect(edited.file.items.find(i => i.id === userId)).toMatchObject({
        text: "Verify OAuth callback + PKCE",
        locked: true,
      });
      const toggled = await checklists.mutate({
        workspaceId: "wks_1",
        op: { type: "toggle", id: userId },
      });
      expect(toggled.file.items.find(i => i.id === userId)?.done).toBe(true);
      const cleared = await checklists.mutate({
        workspaceId: "wks_1",
        op: { type: "clear_done" },
      });
      expect(cleared.file.items.some(i => i.done)).toBe(false);
      const removed = await checklists.mutate({
        workspaceId: "wks_1",
        op: { type: "remove", id: suggested[0]!.id },
      });
      expect(removed.file.items.find(i => i.id === suggested[0]!.id)).toBeUndefined();
      expect(events.some(e => e === "wks_1:checklist")).toBe(true);
      off();

      // Test 60-item limit: evicts oldest unlocked done item first, then errors when full of locked/open items.
      const wsCap = "wks_cap";
      const firstAuto = await checklists.mutate({
        workspaceId: wsCap,
        op: { type: "add", text: "Auto done oldest", source: "agent" },
      });
      await checklists.upsertFromReconciler({
        workspaceId: wsCap,
        completedMatches: ["Auto done oldest"],
      });
      for (let i = 1; i < 60; i += 1) {
        await checklists.mutate({
          workspaceId: wsCap,
          op: { type: "add", text: `User item ${i}` },
        });
      }
      // 61st item evicts the oldest unlocked done item.
      const afterEvict = await checklists.mutate({
        workspaceId: wsCap,
        op: { type: "add", text: "Item 61 triggers eviction" },
      });
      expect(afterEvict.file.items).toHaveLength(60);
      expect(afterEvict.file.items.find(i => i.id === firstAuto.file.items[0]!.id)).toBeUndefined();
      // Now all 60 items are locked open user items -> 62nd throws clear error.
      await expect(
        checklists.mutate({ workspaceId: wsCap, op: { type: "add", text: "Item 62 should fail" } }),
      ).rejects.toThrow(/limit \(60\)/i);
    });

    it("promotes checklist item into a flat board task idempotently and links space_task", async () => {
      const { checklists, boards, links } = await makeEnv();
      await links.setSpaceProject("wks_promo", "pool:alpha");

      const added = await checklists.mutate({
        workspaceId: "wks_promo",
        op: { type: "add", text: "Ship zero-burden checklist drawer" },
      });
      const itemId = added.file.items[0]!.id;

      const firstPromote = await checklists.mutate({
        workspaceId: "wks_promo",
        op: { type: "promote_task", id: itemId },
      });
      expect(firstPromote.promotedTaskId).toBeTruthy();
      expect(firstPromote.promotedProjectId).toBe(INBOX_PROJECT_ID);

      const board = await boards.read(INBOX_PROJECT_ID);
      expect(board.items).toHaveLength(1);
      expect(board.items[0]).toMatchObject({
        id: firstPromote.promotedTaskId,
        kind: "task",
        title: "Ship zero-burden checklist drawer",
        status: "todo",
        poolId: "pool:alpha",
        parentId: null,
        lastActor: "user",
      });

      const idx = await links.snapshotIndex();
      expect(idx.tasksBySpace.get("wks_promo")).toEqual([firstPromote.promotedTaskId]);
      expect(idx.spacesByTask.get(firstPromote.promotedTaskId!)).toEqual(["wks_promo"]);

      // Second promote_task on the same item is idempotent and does not duplicate board tasks.
      const secondPromote = await checklists.mutate({
        workspaceId: "wks_promo",
        op: { type: "promote_task", id: itemId },
      });
      expect(secondPromote.promotedTaskId).toBe(firstPromote.promotedTaskId);
      expect(secondPromote.promotedProjectId).toBe(INBOX_PROJECT_ID);
      expect((await boards.read(INBOX_PROJECT_ID)).items).toHaveLength(1);

      // Concurrent writes on the same workspaceId serialize cleanly without dropping items.
      await Promise.all(
        Array.from({ length: 8 }, (_, idx) =>
          checklists.mutate({
            workspaceId: "wks_concurrent",
            op: { type: "add", text: `Concurrent note #${idx}` },
          }),
        ),
      );
      const concurrentFile = await checklists.read("wks_concurrent");
      expect(concurrentFile.items).toHaveLength(8);
      expect(concurrentFile.revision).toBe(8);
    });

    it("cleans only unlocked non-user items on archiveCleanup and guards path traversal workspaceIds", async () => {
      const { checklists } = await makeEnv();
      const maliciousIds = ["../../etc/passwd", "../escape/ws", "/abs/root/path", "ws\\..\\evil"];

      for (const badId of maliciousIds) {
        const name = safeWorkspaceFileName(badId);
        expect(name).toMatch(/^[a-z0-9_-]+\.json$/);
        await checklists.mutate({ workspaceId: badId, op: { type: "add", text: `Safe note for ${badId}` } });
        const target = checklists.filePathFor(badId);
        expect(path.dirname(target)).toBe(checklists.dir);
      }
      const files = await readdir(checklists.dir);
      expect(files.filter(f => f.endsWith(".json"))).toHaveLength(maliciousIds.length);
      expect((await checklists.readAll())).toHaveLength(maliciousIds.length);

      // Archive cleanup preserves human items and locked items while deleting unlocked auto/suggested drafts.
      await checklists.mutate({ workspaceId: "wks_arch", op: { type: "add", text: "Human open item" } });
      const agentItem = await checklists.mutate({
        workspaceId: "wks_arch",
        op: { type: "add", text: "Unlocked agent draft", source: "agent" },
      });
      const lockedAgent = await checklists.mutate({
        workspaceId: "wks_arch",
        op: { type: "add", text: "Human-edited agent item", source: "agent" },
      });
      await checklists.mutate({
        workspaceId: "wks_arch",
        op: { type: "edit", id: lockedAgent.file.items.at(-1)!.id, text: "Human confirmed agent item" },
      });
      await checklists.upsertFromReconciler({
        workspaceId: "wks_arch",
        suggestedTexts: ["AI suggestion 1", "AI suggestion 2"],
      });

      const cleaned = await checklists.archiveCleanup("wks_arch");
      expect(cleaned.removedAutoCount).toBe(3); // 1 unlocked agent draft + 2 suggested
      expect(cleaned.file.archivedAt).toBeTruthy();
      expect(cleaned.file.items.map(i => i.text)).toEqual([
        "Human open item",
        "Human confirmed agent item",
      ]);
      expect(cleaned.file.items.find(i => i.id === agentItem.file.items[1]!.id)).toBeUndefined();

      // syncWorkspaceMetadata swallows unsupported or throwing hosts.
      await expect(checklists.syncWorkspaceMetadata(null, "wks_arch", { a: 1 })).resolves.toBeUndefined();
      await expect(
        checklists.syncWorkspaceMetadata(
          { workspaces: { ref: () => ({ setMetadata: async () => { throw new Error("unsupported"); } }) } },
          "wks_arch",
          { a: 1 },
        ),
      ).resolves.toBeUndefined();
    });
  });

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

  describe("BoardStore flat task storage", () => {
    it("flattens legacy SQLite parentId rows, ignores parentId on writes, and persists new autoflow fields", async () => {
      const { boards, pluginData } = await makeEnv();
      const projectId = "prj_flat";

      // Create with a missing/non-existent parentId -> accepted without error and flattened to null.
      const created = await boards.write({
        projectId,
        requestId: "flat-create-0001",
        operation: {
          type: "create",
          fields: {
            kind: "task",
            title: "Flat task A",
            body: "body",
            status: "todo",
            priority: "normal",
            pinned: false,
            parentId: "00000000-0000-4000-8000-000000000099",
            lockedFields: ["title"],
            lastActor: "reconciler",
            autoSummary: "Initial summary",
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
      const itemA = created.board.items[0]!;
      expect(itemA.parentId).toBeNull();
      expect(itemA.lockedFields).toEqual(["title"]);
      expect(itemA.lastActor).toBe("reconciler");
      expect(itemA.autoSummary).toBe("Initial summary");
      expect(itemA.lastAutoTransition?.from).toBe("todo");
      expect(itemA.reconcileCursor?.turnId).toBe("turn-9");

      // Update attempting to set self-parentId -> succeeds and keeps parentId=null.
      const updated = await boards.write({
        projectId,
        requestId: "flat-update-0002",
        operation: {
          type: "update",
          id: itemA.id,
          expectedRevision: itemA.revision,
          fields: { parentId: itemA.id, status: "doing" },
        },
      });
      expect(updated.board.items[0]!.parentId).toBeNull();
      expect(updated.board.items[0]!.status).toBe("doing");

      // Inject a legacy SQLite row directly with a non-null parentId and verify reopened BoardStore reads it flattened.
      boards.close();
      const db = new DatabaseSync(path.join(pluginData, "boards", "boards.sqlite"));
      const legacyId = "00000000-0000-4000-8000-000000000777";
      const legacyRow = {
        ...itemA,
        id: legacyId,
        title: "Legacy nested row",
        parentId: itemA.id,
      };
      db.prepare(
        "INSERT INTO items (project_id, item_id, position, item_json, history_keys_json, deleted_at, updated_at) VALUES (?, ?, ?, ?, '[]', NULL, ?)",
      ).run(projectId, legacyId, 99, JSON.stringify(legacyRow), legacyRow.updatedAt);
      db.close();

      const reopened = new BoardStore(path.join(pluginData, "boards"));
      try {
        const snap = await reopened.read(projectId);
        const loadedLegacy = snap.items.find(i => i.id === legacyId);
        expect(loadedLegacy).toBeTruthy();
        expect(loadedLegacy!.parentId).toBeNull();
        const direct = await reopened.getItem(legacyId);
        expect(direct?.item.parentId).toBeNull();
        const loadedA = snap.items.find(i => i.id === itemA.id)!;
        expect(loadedA.autoSummary).toBe("Initial summary");
        expect(loadedA.lastAutoTransition).toMatchObject({ from: "todo", to: "doing" });
        expect(loadedA.reconcileCursor).toMatchObject({ turnId: "turn-9", headCommit: "1234567" });
      } finally {
        reopened.close();
      }
    });
  });

  describe("StateReconciler zero-burden upgrades", () => {
    it("routes unbound Space progress to checklist suggested + summaryDigest without polluting board, syncs metadata, and appends idempotent turn digest", async () => {
      const { env, boards, taxonomy, links, stateBus, checklists } = await makeEnv();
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
        checklists,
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
          shouldRegisterTask: true, // Even if planner requests auto-register, board must stay clean!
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

      // Board MUST have 0 auto-created tasks!
      expect((await boards.readAll()).flatMap(b => b.items)).toHaveLength(0);

      // Checklist received summaryDigest and suggested items instead.
      const checklist = await checklists.read("wks_free");
      expect(checklist.summaryDigest?.text).toBe("Extracted JWT verification and added unit tests");
      expect(checklist.summaryDigest?.turnId).toBe("turn-100");
      expect(checklist.items.filter(i => i.kind === "suggested").map(i => i.text)).toEqual([
        "Add integration test for expired token",
        "Update API docs",
      ]);

      // Workspace metadata was synced for zero-polling UI badges.
      expect(wsMeta[WORKSPACE_META_KEYS.CHECKLIST_STATS]).toMatchObject({ open: 0, done: 0, suggested: 2 });
      expect(wsMeta[WORKSPACE_META_KEYS.SUMMARY_DIGEST]).toMatchObject({
        text: "Extracted JWT verification and added unit tests",
      });

      // Timeline digest card appended once with Paseo protocol required fields (type: "plugin", id, kind, version, data).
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

      // Archive trigger cleans unlocked AI suggested items while keeping user items.
      await checklists.mutate({ workspaceId: "wks_free", op: { type: "add", text: "Keep human reminder" } });
      await reconciler.reconcileWorkspace({
        workspaceId: "wks_free",
        trigger: "workspace.archive.after",
        paseo: fakePaseo,
      });
      const afterArchive = await checklists.read("wks_free");
      expect(afterArchive.items.map(i => i.text)).toEqual(["Keep human reminder"]);
      expect(wsMeta[WORKSPACE_META_KEYS.CHECKLIST_STATS]).toMatchObject({ open: 1, done: 0, suggested: 0 });
    });

    it("does not bulk-flip unrelated todo cards, records autoSummary/lastAutoTransition on targeted flip, and supports 1-click undoTaskTransition", async () => {
      const { env, boards, taxonomy, links, stateBus, checklists } = await makeEnv();

      // Case 1: Space with 2 unrelated todo tasks + generic file change -> neither gets blindly flipped.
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
        checklists,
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

      // Case 2: Evidence uniquely matches tA ("billing/invoice.ts") -> ONLY tA moves to doing, tB remains todo!
      const targetedRec = new StateReconciler({
        boards,
        taxonomy,
        links,
        checklists,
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

      // Case 3: undoTaskTransition restores `todo`, clears lastAutoTransition, locks `status`, sets lastActor='user', and emits board event.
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

      // Calling undo again with no lastAutoTransition throws a clear error.
      await expect(
        targetedRec.undoTaskTransition({ projectId: INBOX_PROJECT_ID, itemId: tA.itemId }),
      ).rejects.toThrow(/no automatic/i);

      // Re-running reconciler respects the new `status` lock and keeps tA at `todo`.
      await targetedRec.reconcileWorkspace({ workspaceId: "wks_multi", turnId: "turn-203", paseo: fakePaseoMulti });
      const afterRelock = (await boards.read(INBOX_PROJECT_ID)).items.find(i => i.id === tA.itemId)!;
      expect(afterRelock.status).toBe("todo");
    });
  });

  describe("SpaceInboxService", () => {
    it("returns empty needsYou when only idle/unread agents exist, aggregates blocking needsYou in severity order, and filters by poolId/workspaceId", async () => {
      const { env, boards, taxonomy, links, launches, designs, checklists, stateBus } = await makeEnv();

      // Create two pools in taxonomy.
      const tax1 = await taxonomy.write(0, current =>
        applyTaxonomyOperation(current, { type: "pool.create", name: "Core API", color: "blue" }),
      );
      const tax2 = await taxonomy.write(tax1.revision, current =>
        applyTaxonomyOperation(current, { type: "pool.create", name: "Web Studio", color: "green" }),
      );
      const poolCore = tax2.pools[0]!.id;
      const poolWeb = tax2.pools[1]!.id;

      const inbox = new SpaceInboxService({ checklists, boards, taxonomy, links, launches, designs, env });

      // 1. Only idle/completed-unread agents -> needsYou MUST be strictly empty (zero false noise).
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

      // 2. Populate cross-Space checklists, linked tasks, designs, and all blocking needsYou types.
      await checklists.mutate({ workspaceId: "wks_core", op: { type: "add", text: "Check DB indexes" } });
      await checklists.upsertFromReconciler({
        workspaceId: "wks_core",
        summaryText: "Optimized query latency by 40%",
        suggestedTexts: ["Add load test"],
      });
      await links.setSpaceProject("wks_web", poolWeb);

      const coreTask = await boards.write({
        projectId: INBOX_PROJECT_ID,
        requestId: "inbox-task-core-1",
        operation: {
          type: "create",
          fields: {
            kind: "task",
            title: "Query optimizer",
            body: "",
            status: "doing",
            priority: "normal",
            pinned: false,
            poolId: poolCore,
            lastActor: "reconciler",
            autoSummary: "Indexed hot table",
            lastAutoTransition: { from: "todo", to: "doing", at: "2026-12-25T11:00:00.000Z", reason: "git changes" },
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
      await links.link({ relation: "space_task", fromType: "space", fromId: "wks_core", toType: "task", toId: coreTask.itemId });
      await links.link({ relation: "space_task", fromType: "space", fromId: "wks_web", toType: "task", toId: webTask.itemId });

      // Create a design in `in_review` with 1 open decision under poolWeb & wks_web.
      const admin = new AdminService({ env, boards, taxonomy, links, stateBus });
      const reviewDesign = await admin.createDesign({
        slug: "web-nav",
        title: "Web Navigation",
        archetype: "ui",
        artboards: [{ id: "nav", title: "Nav", width: 1440 }],
        workspaceId: "wks_web",
        projectId: poolWeb,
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

      // Create a second design with needsDevSync=true via approved baseline + active un-synced dev launch under poolCore.
      const syncDesign = await admin.createDesign({
        slug: "api-flow",
        title: "API Flow",
        archetype: "diagram",
        artboards: [{ id: "seq", title: "Seq", width: 1440 }],
        workspaceId: "wks_core",
        projectId: poolCore,
        bindCurrentSpace: true,
      });
      await links.link({ relation: "design_task", fromType: "design", fromId: syncDesign.designId, toType: "task", toId: coreTask.itemId, role: "primary" });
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
      // Seed an active dev launch for coreTask so needsDevSyncFor returns true (v1.0 not synced to ag_dev_core).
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
          itemId: coreTask.itemId,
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
                metadata: { [WORKSPACE_META_KEYS.POOL_ID]: poolCore },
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
      // One blocker chip max per design: `web-nav` merges decision + in_review into a single `decision` chip.
      expect(full.needsYou.map(n => n.kind)).toEqual([
        "permission",
        "error",
        "decision",
        "dev_sync",
      ]);
      expect(full.needsYou[0]).toMatchObject({ kind: "permission", agentId: "ag_dev_core", count: 2, poolId: poolCore });
      expect(full.needsYou[1]).toMatchObject({ kind: "error", agentId: "ag_web_err", poolId: poolWeb });
      expect(full.needsYou[2]).toMatchObject({ kind: "decision", designSlug: "web-nav", count: 1, poolId: poolWeb });
      expect(full.needsYou[3]).toMatchObject({ kind: "dev_sync", designSlug: "api-flow", poolId: poolCore });

      const coreSpace = full.spaces.find(s => s.workspaceId === "wks_core")!;
      expect(coreSpace).toMatchObject({
        title: "Core Space",
        poolId: poolCore,
        poolName: "Core API",
        checklistOpen: 1,
        checklistDone: 0,
        checklistSuggested: 1,
        attention: "permission",
      });
      expect(coreSpace.linkedTasks[0]).toMatchObject({
        itemId: coreTask.itemId,
        autoSummary: "Indexed hot table",
        lastActor: "reconciler",
        hasUndo: true,
      });
      expect(full.totals).toMatchObject({
        needsYouCount: 4,
        activeSpacesWithChecklist: 1,
        openChecklistItems: 1,
        todoTasks: 1,
        doingTasks: 1,
        doneTasks: 0,
      });

      // Pool filter narrows spaces, needsYou, and totals strictly to poolWeb.
      const webOnly = await inbox.read({ poolId: poolWeb }, busyPaseo);
      expect(webOnly.spaces.map(s => s.workspaceId)).toEqual(["wks_web"]);
      expect(webOnly.needsYou.map(n => n.kind)).toEqual(["error", "decision"]);
      expect(webOnly.totals).toMatchObject({
        needsYouCount: 2,
        todoTasks: 1,
        doingTasks: 0,
        doneTasks: 0,
      });

      // Workspace filter focuses a single Space.
      const coreOnly = await inbox.read({ workspaceId: "wks_core" }, busyPaseo);
      expect(coreOnly.spaces.map(s => s.workspaceId)).toEqual(["wks_core"]);
      expect(coreOnly.needsYou.map(n => n.kind)).toEqual(["permission", "dev_sync"]);
    });

    it("runs AI summary or deterministic fallback on manual trigger and populates live unlocked items", async () => {
      const { env, boards, taxonomy, links, stateBus, checklists } = await makeEnv();
      const reconciler = new StateReconciler({
        boards,
        taxonomy,
        links,
        checklists,
        stateBus,
        env,
        debounceMs: 0,
        probeGit: async () => null,
        planWithLlm: async () => null,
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
                  { item: { type: "assistant_message", text: "Reviewed the cache invalidation strategy and identified two concrete steps:\n- Completed audit of Redis TTL keys\n- Add version prefix before rollout" } },
                ],
              }),
            },
          }),
        },
      } as never;

      await reconciler.reconcileWorkspace({
        workspaceId: "wks_chat_only",
        trigger: "manual",
        paseo: fakePaseo,
      });

      const file = await checklists.read("wks_chat_only");
      expect(file.summaryDigest?.text).toContain("cache invalidation");
      expect(file.items.filter(i => i.kind === "item" && i.source === "reconciler").length).toBeGreaterThanOrEqual(2);
      expect(file.items.every(i => !i.locked)).toBe(true);
    });
  });
});
