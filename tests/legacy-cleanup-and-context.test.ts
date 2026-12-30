import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { runCli, type CliDeps } from "../server/cli";
import { designLibraryRoot } from "../server/design-library";
import { LinkStore } from "../server/links";
import { SpaceContextProjection } from "../server/projections/space-context-projection";
import { BoardStore } from "../server/store";
import { runLegacyTaskCleanup } from "../server/store/legacy-cleanup";
import { TaxonomyStore } from "../server/taxonomy";
import { closeUnifiedDb, openUnifiedDb, unifiedDbPath } from "../server/unified-db";
import { WorkspaceTitleCache } from "../server/workspace-titles";
import { readTaskContextRpc } from "../shared/board";
import { INBOX_PROJECT_ID, type BoardItem } from "../shared/schema";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  closeUnifiedDb();
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

function makeItem(overrides: Partial<BoardItem> & { id: string; title: string }): BoardItem {
  const now = "2026-12-30T00:00:00.000Z";
  return {
    projectId: INBOX_PROJECT_ID,
    kind: "task",
    body: "",
    status: "todo",
    workType: "requirement",
    priority: "normal",
    pinned: false,
    due: null,
    tags: [],
    source: null,
    parentId: null,
    poolId: null,
    repoId: null,
    completedAt: null,
    snapshot: null,
    lastAutoTransition: null,
    revision: 1,
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
    historyCount: 0,
    ...overrides,
  };
}

describe("SpaceContextProjection.loadTaskContext", () => {
  it("returns multi-level descendants (including inbox tasks) and accurate linkedDesigns artboardCount matching readTaskContextRpc schema", async () => {
    const home = await makeTempDir("pn-task-ctx-");
    const env = { PASEO_HOME: home };
    const boardsRoot = path.join(home, "plugin-data", "paseo-project-notes", "boards");
    const dataRoot = path.join(home, "plugin-data", "paseo-project-notes");

    const boards = new BoardStore(boardsRoot);
    const links = new LinkStore({ env });
    const taxonomy = new TaxonomyStore(dataRoot);
    const workspaceTitles = new WorkspaceTitleCache(dataRoot);

    const rootRes = await boards.write({
      projectId: INBOX_PROJECT_ID,
      requestId: "ctx-root-0001",
      operation: {
        type: "create",
        fields: {
          kind: "task",
          title: "Root Epic",
          body: "",
          status: "doing",
          priority: "high",
          pinned: false,
        },
      },
    });
    const midRes = await boards.write({
      projectId: INBOX_PROJECT_ID,
      requestId: "ctx-mid-0002",
      operation: {
        type: "create",
        fields: {
          kind: "task",
          title: "Child Feature",
          body: "",
          status: "todo",
          priority: "normal",
          pinned: false,
          parentId: rootRes.itemId,
        },
      },
    });
    const leafInboxRes = await boards.write({
      projectId: INBOX_PROJECT_ID,
      requestId: "ctx-leaf-0003",
      operation: {
        type: "create",
        fields: {
          kind: "idea",
          title: "Grandchild Inbox Idea",
          body: "",
          status: "inbox",
          priority: "normal",
          pinned: false,
          parentId: midRes.itemId,
        },
      },
    });

    // Create two design directories linked to rootRes: one with 3 artboards, one with 0 artboards.
    const designsBase = designLibraryRoot(env);
    const design3Dir = path.join(designsBase, "dsn-aaa11111", "multi-board-spec");
    const design0Dir = path.join(designsBase, "dsn-bbb22222", "empty-draft");
    await mkdir(design3Dir, { recursive: true });
    await mkdir(design0Dir, { recursive: true });

    await writeFile(
      path.join(design3Dir, "design.json"),
      JSON.stringify({
        title: "Multi-Board Spec",
        archetype: "spec",
        artboards: [
          { id: "b1", title: "Overview", file: "01-overview.html", width: 1200 },
          { id: "b2", title: "Flow", file: "02-flow.html", width: 1200 },
          { id: "b3", title: "States", file: "03-states.html", width: 1200 },
        ],
      }),
      "utf8",
    );
    await writeFile(
      path.join(design0Dir, "design.json"),
      JSON.stringify({
        title: "Empty Draft",
        archetype: "diagram",
        artboards: [],
      }),
      "utf8",
    );

    await links.link({
      relation: "design_task",
      fromType: "design",
      fromId: "dsn-aaa11111/multi-board-spec",
      toType: "task",
      toId: rootRes.itemId,
      role: "primary",
    });
    await links.link({
      relation: "design_task",
      fromType: "design",
      fromId: "dsn-bbb22222/empty-draft",
      toType: "task",
      toId: rootRes.itemId,
      role: "reference",
    });

    const projection = new SpaceContextProjection();
    const ctx = await projection.loadTaskContext({
      itemId: rootRes.itemId,
      paseo: {},
      boards,
      links,
      launches: { records: async () => ({ records: [] }) },
      taxonomy,
      spaces: { read: async () => ({ version: 1, entries: {}, log: [] }) },
      workspaceTitles,
      env,
    });

    expect(ctx.task?.id).toBe(rootRes.itemId);
    expect(ctx.descendants.map(d => d.id)).toEqual([midRes.itemId, leafInboxRes.itemId]);

    const bySlug = new Map(ctx.linkedDesigns.map(d => [d.slug, d]));
    expect(bySlug.get("multi-board-spec")?.artboardCount).toBe(3);
    expect(bySlug.get("empty-draft")?.artboardCount).toBe(0);

    // Output must satisfy readTaskContextRpc Zod contract.
    const parsed = readTaskContextRpc.output.parse(ctx);
    expect(parsed.linkedDesigns).toHaveLength(2);
    expect(parsed.descendants).toHaveLength(2);

    // Ancestor chain from leaf returns root -> mid.
    const leafCtx = await projection.loadTaskContext({
      itemId: leafInboxRes.itemId,
      paseo: {},
      boards,
      links,
      launches: { records: async () => ({ records: [] }) },
      taxonomy,
      spaces: { read: async () => ({ version: 1, entries: {}, log: [] }) },
      workspaceTitles,
      env,
    });
    expect(leafCtx.ancestors.map(a => a.id)).toEqual([rootRes.itemId, midRes.itemId]);

    boards.close();
  });

  it("retains legacy kind='idea' nodes in both ancestors and descendants while excluding deleted and prompt items", async () => {
    const home = await makeTempDir("pn-task-ctx-idea-");
    const env = { PASEO_HOME: home };
    const dataRoot = path.join(home, "plugin-data", "paseo-project-notes");

    const ideaRootId = "11111111-1111-4111-8111-111111111111";
    const taskMidId = "22222222-2222-4222-8222-222222222222";
    const ideaChildId = "33333333-3333-4333-8333-333333333333";
    const taskGrandChildId = "44444444-4444-4444-8444-444444444444";
    const deletedIdeaId = "55555555-5555-4555-8555-555555555555";
    const promptItemId = "66666666-6666-4666-8666-666666666666";

    // Cross-board idea ancestor on another board + idea child + task grandchild + deleted/prompt noise.
    const ideaRoot = makeItem({
      id: ideaRootId,
      projectId: "prj_external",
      kind: "idea",
      status: "inbox",
      title: "Legacy Idea Ancestor",
    });
    const taskMid = makeItem({
      id: taskMidId,
      projectId: INBOX_PROJECT_ID,
      kind: "task",
      status: "doing",
      title: "Active Task",
      parentId: ideaRootId,
    });
    const ideaChild = makeItem({
      id: ideaChildId,
      projectId: INBOX_PROJECT_ID,
      kind: "idea",
      status: "inbox",
      title: "Idea Child Node",
      parentId: taskMidId,
    });
    const taskGrandChild = makeItem({
      id: taskGrandChildId,
      projectId: INBOX_PROJECT_ID,
      kind: "task",
      status: "todo",
      title: "Grandchild Task Under Idea",
      parentId: ideaChildId,
    });
    const deletedIdea = makeItem({
      id: deletedIdeaId,
      projectId: INBOX_PROJECT_ID,
      kind: "idea",
      status: "inbox",
      title: "Deleted Idea",
      parentId: taskMidId,
      deletedAt: "2026-12-30T01:00:00.000Z",
    });
    const promptNoise = makeItem({
      id: promptItemId,
      projectId: INBOX_PROJECT_ID,
      kind: "prompt",
      status: "todo",
      title: "Prompt Noise",
      parentId: taskMidId,
    });

    const allById = new Map<string, { item: BoardItem; projectId: string }>([
      [ideaRoot.id, { item: ideaRoot, projectId: ideaRoot.projectId }],
      [taskMid.id, { item: taskMid, projectId: taskMid.projectId }],
      [ideaChild.id, { item: ideaChild, projectId: ideaChild.projectId }],
      [taskGrandChild.id, { item: taskGrandChild, projectId: taskGrandChild.projectId }],
      [deletedIdea.id, { item: deletedIdea, projectId: deletedIdea.projectId }],
      [promptNoise.id, { item: promptNoise, projectId: promptNoise.projectId }],
    ]);

    const fakeBoards = {
      getItemsByIds: async (ids: Iterable<string>, opts?: { includeDeleted?: boolean }) => {
        const res = new Map<string, { item: BoardItem; projectId: string }>();
        for (const id of ids) {
          const hit = allById.get(id);
          if (!hit) continue;
          if (!opts?.includeDeleted && hit.item.deletedAt !== null) continue;
          res.set(id, hit);
        }
        return res;
      },
      findItemsByPrefix: async () => [],
      read: async (projectId: string) => ({
        projectId,
        revision: 1,
        items: [...allById.values()].filter(v => v.projectId === projectId).map(v => v.item),
      }),
      getDescendants: async (itemId: string) =>
        itemId === taskMidId ? [ideaChild, taskGrandChild, deletedIdea, promptNoise] : [],
    } as unknown as BoardStore;

    const links = new LinkStore({ env });
    const taxonomy = new TaxonomyStore(dataRoot);
    const workspaceTitles = new WorkspaceTitleCache(dataRoot);

    const projection = new SpaceContextProjection();
    const ctx = await projection.loadTaskContext({
      itemId: taskMidId,
      paseo: {},
      boards: fakeBoards,
      links,
      launches: { records: async () => ({ records: [] }) },
      taxonomy,
      spaces: { read: async () => ({ version: 1, entries: {}, log: [] }) },
      workspaceTitles,
      env,
    });

    expect(ctx.ancestors.map(a => a.id)).toEqual([ideaRootId]);
    expect(ctx.descendants.map(d => d.id)).toEqual([ideaChildId, taskGrandChildId]);
  });
});

describe("runLegacyTaskCleanup & CLI `notes cleanup`", () => {
  async function seedLegacyFixture() {
    const root = await makeTempDir("pn-legacy-cleanup-");
    const store = new BoardStore(root);
    const now = "2026-12-30T00:00:00.000Z";

    // Create tasks via BoardStore to initialize unified SQLite v2 schema cleanly.
    const tParent = await store.write({
      projectId: INBOX_PROJECT_ID,
      requestId: "seed-parent-001",
      operation: {
        type: "create",
        fields: {
          kind: "task",
          title: "Parent With Pool",
          body: "",
          status: "doing",
          priority: "normal",
          pinned: false,
          poolId: "pool-parent",
        },
      },
    });
    const tChildFromParent = await store.write({
      projectId: INBOX_PROJECT_ID,
      requestId: "seed-child-002",
      operation: {
        type: "create",
        fields: {
          kind: "task",
          title: "Grandchild Inheriting Parent Pool",
          body: "",
          status: "todo",
          priority: "normal",
          pinned: false,
          parentId: tParent.itemId,
        },
      },
    });
    const tSpaceParent = await store.write({
      projectId: INBOX_PROJECT_ID,
      requestId: "seed-space-parent-003",
      operation: {
        type: "create",
        fields: {
          kind: "task",
          title: "Space Owned Parent",
          body: "",
          status: "doing",
          priority: "normal",
          pinned: false,
        },
      },
    });
    const tSpaceGrandChild = await store.write({
      projectId: INBOX_PROJECT_ID,
      requestId: "seed-space-child-004",
      operation: {
        type: "create",
        fields: {
          kind: "task",
          title: "Child Of Space Owned Parent",
          body: "",
          status: "todo",
          priority: "normal",
          pinned: false,
          parentId: tSpaceParent.itemId,
        },
      },
    });
    const tSingleRepoBoard = await store.write({
      projectId: "repo-alpha",
      requestId: "seed-repo-single-005",
      operation: {
        type: "create",
        fields: {
          kind: "task",
          title: "Repo Alpha Task (Single-Repo Pool Wins Over Multi-Repo)",
          body: "",
          status: "todo",
          priority: "normal",
          pinned: false,
        },
      },
    });
    const tUniqueMultiRepo = await store.write({
      projectId: INBOX_PROJECT_ID,
      requestId: "seed-repo-unique-006",
      operation: {
        type: "create",
        fields: {
          kind: "task",
          title: "Repo Beta Task (Unique Multi-Repo Pool)",
          body: "",
          status: "todo",
          priority: "normal",
          pinned: false,
          repoId: "repo-beta",
        },
      },
    });
    const tAmbiguousRepo = await store.write({
      projectId: INBOX_PROJECT_ID,
      requestId: "seed-repo-ambig-007",
      operation: {
        type: "create",
        fields: {
          kind: "task",
          title: "Ambiguous Shared Repo Task",
          body: "",
          status: "todo",
          priority: "normal",
          pinned: false,
          repoId: "repo-shared",
        },
      },
    });
    const tLockedPool = await store.write({
      projectId: "repo-alpha",
      requestId: "seed-locked-008",
      operation: {
        type: "create",
        fields: {
          kind: "task",
          title: "User Locked Pool & Repo Task",
          body: "",
          status: "todo",
          priority: "normal",
          pinned: false,
          parentId: tParent.itemId,
          lockedFields: ["poolId", "repoId"],
        },
      },
    });
    const tAllDirtySnapshot = await store.write({
      projectId: INBOX_PROJECT_ID,
      requestId: "seed-dirty-only-009",
      operation: {
        type: "create",
        fields: {
          kind: "task",
          title: "All-Dirty Snapshot Task",
          body: "",
          status: "done",
          priority: "normal",
          pinned: false,
          poolId: "pool-parent",
        },
      },
    });
    const tDeleted = await store.write({
      projectId: "repo-alpha",
      requestId: "seed-deleted-010",
      operation: {
        type: "create",
        fields: {
          kind: "task",
          title: "Deleted Task With Dirty Snapshot",
          body: "",
          status: "todo",
          priority: "normal",
          pinned: false,
        },
      },
    });
    await store.write({
      projectId: "repo-alpha",
      requestId: "seed-deleted-010-del",
      operation: { type: "delete", id: tDeleted.itemId, expectedRevision: 1 },
    });

    // Inject raw legacy dirty snapshots, projects, workspaces, and entity_links directly into SQLite.
    const db = openUnifiedDb(root);

    // Projects:
    // - pool-alpha-only: single-repo [repo-alpha]
    // - pool-suite-a: multi-repo [repo-alpha, repo-beta, repo-shared]
    // - pool-suite-b: multi-repo [repo-shared, repo-gamma]
    const insertProject = db.prepare(
      "INSERT INTO projects (id, name, color, sort_order, repo_ids_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    );
    insertProject.run("pool-alpha-only", "Alpha Only", "blue", 1, JSON.stringify(["repo-alpha"]), now, now);
    insertProject.run("pool-suite-a", "Suite A", "green", 2, JSON.stringify(["repo-alpha", "repo-beta", "repo-shared"]), now, now);
    insertProject.run("pool-suite-b", "Suite B", "purple", 3, JSON.stringify(["repo-shared", "repo-gamma"]), now, now);

    // Workspace + space_task link for Priority 2
    db.prepare(
      "INSERT INTO workspaces (workspace_id, pool_id, state, created_at, updated_at) VALUES (?, ?, 'active', ?, ?)",
    ).run("wks_space_1", "pool-from-space", now, now);
    db.prepare(
      `INSERT INTO entity_links (id, relation, from_type, from_id, to_type, to_id, created_at, updated_at)
       VALUES (?, 'space_task', 'space', ?, 'task', ?, ?, ?)`,
    ).run(`space_task:wks_space_1->${tSpaceParent.itemId}`, "wks_space_1", tSpaceParent.itemId, now, now);

    // Link a design to tParent so duplicate design ref in tParent.snapshot_json is stripped.
    db.prepare(
      `INSERT INTO entity_links (id, relation, from_type, from_id, to_type, to_id, role, created_at, updated_at)
       VALUES (?, 'design_task', 'design', ?, 'task', ?, 'primary', ?, ?)`,
    ).run(
      `design_task:dsn-dcac466a/can-word-admin->${tParent.itemId}`,
      "dsn-dcac466a/can-word-admin",
      tParent.itemId,
      now,
      now,
    );

    // Raw legacy snapshots containing source files, build configs, bare commits, scratch/tmp paths, duplicate linked design, and valid docs.
    const updateSnap = db.prepare("UPDATE tasks SET snapshot_json = ? WHERE id = ?");
    updateSnap.run(
      JSON.stringify({
        updatedAt: now,
        goal: "Ship admin overhaul",
        authorityRefs: [
          "client/board.tsx",
          "server/store.ts:42",
          "app/main.go",
          "scripts/job.py",
          "styles/theme.css",
          "package.json",
          "matey-server d06e6c78",
          "scratch/notes.md",
          "/tmp/debug-plan.md",
          "/home/geeyu/.gemini/antigravity-cli/brain/abc/scratch/draft.md",
          "design:dsn-dcac466a/can-word-admin",
          "design:dsn-other999/unlinked-ref",
          "can-word-admin/00-总览.md",
          "spec/ir/apis/resource_admin.yaml",
          "https://example.com/prd",
          "viking://user/geeyu/memories/preferences/owner.md",
        ],
      }),
      tParent.itemId,
    );
    updateSnap.run(
      JSON.stringify({
        updatedAt: now,
        goal: "Pure code refactor",
        branch: "feat/cleanup",
        headCommit: "d06e6c78",
        authorityRefs: [
          "server/cli.ts",
          "matey-server d06e6c78",
          "scratch/temp-notes.md",
        ],
      }),
      tAllDirtySnapshot.itemId,
    );
    updateSnap.run(
      JSON.stringify({
        updatedAt: now,
        authorityRefs: ["client/legacy.tsx", "docs/kept.md"],
      }),
      tDeleted.itemId,
    );

    // Record initial board revisions before cleanup.
    const boardRevBefore = new Map<string, { revision: number; token: string }>();
    for (const row of db.prepare("SELECT project_id, revision, token FROM boards").all() as Array<{
      project_id: string;
      revision: number;
      token: string;
    }>) {
      boardRevBefore.set(row.project_id, { revision: row.revision, token: row.token });
    }

    return {
      root,
      store,
      boardRevBefore,
      ids: {
        tParent: tParent.itemId,
        tChildFromParent: tChildFromParent.itemId,
        tSpaceParent: tSpaceParent.itemId,
        tSpaceGrandChild: tSpaceGrandChild.itemId,
        tSingleRepoBoard: tSingleRepoBoard.itemId,
        tUniqueMultiRepo: tUniqueMultiRepo.itemId,
        tAmbiguousRepo: tAmbiguousRepo.itemId,
        tLockedPool: tLockedPool.itemId,
        tAllDirtySnapshot: tAllDirtySnapshot.itemId,
        tDeleted: tDeleted.itemId,
      },
    };
  }

  it("supports safe dry-run preview, atomic apply with WAL-safe backup, strict lock respect, board revision bump, and 100% idempotent rerun", async () => {
    const { root, store, boardRevBefore, ids } = await seedLegacyFixture();

    // 1. Dry-run previews changes without mutating SQLite or creating backups.
    const dryReport = await runLegacyTaskCleanup(root, { dryRun: true });
    expect(dryReport.dryRun).toBe(true);
    expect(dryReport.backupPath).toBeNull();
    expect(dryReport.scannedTasks).toBe(10);
    expect(dryReport.snapshotCleanedCount).toBe(3);
    expect(dryReport.strippedRefsCount).toBe(11 + 3 + 1);
    expect(dryReport.poolBackfilledCount).toBe(5); // childFromParent, spaceParent, spaceGrandChild, singleRepoBoard, uniqueMultiRepo
    expect(dryReport.repoBackfilledCount).toBe(1); // singleRepoBoard (tLockedPool has locked repoId, tDeleted is deleted)
    expect(dryReport.affectedBoards).toEqual([INBOX_PROJECT_ID, "repo-alpha"]);
    expect(dryReport.sampleChanges.length).toBeGreaterThan(0);

    // Verify zero writes happened during dryRun.
    const dbAfterDry = openUnifiedDb(root);
    const parentSnapAfterDry = dbAfterDry
      .prepare("SELECT snapshot_json FROM tasks WHERE id = ?")
      .get(ids.tParent) as { snapshot_json: string };
    expect(parentSnapAfterDry.snapshot_json).toContain("client/board.tsx");
    const inboxBoardAfterDry = dbAfterDry
      .prepare("SELECT revision, token FROM boards WHERE project_id = ?")
      .get(INBOX_PROJECT_ID) as { revision: number; token: string };
    expect(inboxBoardAfterDry).toEqual(boardRevBefore.get(INBOX_PROJECT_ID));

    // 2. Apply cleanup (with default backup: true).
    const applied = await runLegacyTaskCleanup(root, { dryRun: false });
    expect(applied.dryRun).toBe(false);
    expect(applied.backupPath).toBeTruthy();
    expect(path.dirname(applied.backupPath!)).toBe(path.dirname(unifiedDbPath(root)));
    expect(path.basename(applied.backupPath!)).toMatch(/^boards\.sqlite\.bak-/);
    expect(existsSync(applied.backupPath!)).toBe(true);
    expect(applied.snapshotCleanedCount).toBe(3);
    expect(applied.strippedRefsCount).toBe(15);
    expect(applied.poolBackfilledCount).toBe(5);
    expect(applied.repoBackfilledCount).toBe(1);
    expect(applied.affectedBoards).toEqual([INBOX_PROJECT_ID, "repo-alpha"]);

    // Verify backup is a valid standalone SQLite snapshot containing pre-cleanup WAL data.
    const backupDb = new DatabaseSync(applied.backupPath!, { readOnly: true });
    try {
      const backupParent = backupDb
        .prepare("SELECT snapshot_json FROM tasks WHERE id = ?")
        .get(ids.tParent) as { snapshot_json: string };
      expect(backupParent.snapshot_json).toContain("client/board.tsx");
      const backupChild = backupDb
        .prepare("SELECT pool_id FROM tasks WHERE id = ?")
        .get(ids.tChildFromParent) as { pool_id: string | null };
      expect(backupChild.pool_id).toBeNull();
    } finally {
      backupDb.close();
    }

    // Verify cleaned snapshots directly in SQLite.
    const db = openUnifiedDb(root);
    const parentRow = db
      .prepare("SELECT snapshot_json FROM tasks WHERE id = ?")
      .get(ids.tParent) as { snapshot_json: string };
    expect(JSON.parse(parentRow.snapshot_json).authorityRefs).toEqual([
      "design:dsn-other999/unlinked-ref",
      "can-word-admin/00-总览.md",
      "spec/ir/apis/resource_admin.yaml",
      "https://example.com/prd",
      "viking://user/geeyu/memories/preferences/owner.md",
    ]);

    const allDirtyRow = db
      .prepare("SELECT snapshot_json FROM tasks WHERE id = ?")
      .get(ids.tAllDirtySnapshot) as { snapshot_json: string };
    const allDirtySnap = JSON.parse(allDirtyRow.snapshot_json) as Record<string, unknown>;
    expect(Object.prototype.hasOwnProperty.call(allDirtySnap, "authorityRefs")).toBe(false);
    expect(allDirtySnap.goal).toBe("Pure code refactor");
    expect(allDirtySnap.headCommit).toBe("d06e6c78");

    const deletedRow = db
      .prepare("SELECT snapshot_json, pool_id, repo_id FROM tasks WHERE id = ?")
      .get(ids.tDeleted) as { snapshot_json: string; pool_id: string | null; repo_id: string | null };
    expect(JSON.parse(deletedRow.snapshot_json).authorityRefs).toEqual(["docs/kept.md"]);
    expect(deletedRow.pool_id).toBeNull();
    expect(deletedRow.repo_id).toBeNull();

    // Verify pool_id & repo_id backfill priorities and locks.
    const taskMeta = (id: string) =>
      db.prepare("SELECT pool_id, repo_id FROM tasks WHERE id = ?").get(id) as {
        pool_id: string | null;
        repo_id: string | null;
      };
    expect(taskMeta(ids.tChildFromParent)).toEqual({ pool_id: "pool-parent", repo_id: null });
    expect(taskMeta(ids.tSpaceParent)).toEqual({ pool_id: "pool-from-space", repo_id: null });
    expect(taskMeta(ids.tSpaceGrandChild)).toEqual({ pool_id: "pool-from-space", repo_id: null });
    expect(taskMeta(ids.tSingleRepoBoard)).toEqual({ pool_id: "pool-alpha-only", repo_id: "repo-alpha" });
    expect(taskMeta(ids.tUniqueMultiRepo)).toEqual({ pool_id: "pool-suite-a", repo_id: "repo-beta" });
    expect(taskMeta(ids.tAmbiguousRepo)).toEqual({ pool_id: null, repo_id: "repo-shared" });
    // Locked poolId & repoId must NEVER be overwritten.
    expect(taskMeta(ids.tLockedPool)).toEqual({ pool_id: null, repo_id: null });

    // Verify boards.revision incremented and BoardStore cache immediately observes updated items.
    for (const boardId of [INBOX_PROJECT_ID, "repo-alpha"]) {
      const before = boardRevBefore.get(boardId)!;
      const after = db
        .prepare("SELECT revision, token FROM boards WHERE project_id = ?")
        .get(boardId) as { revision: number; token: string };
      expect(after.revision).toBe(before.revision + 1);
      expect(after.token).not.toBe(before.token);
    }
    const hydratedRepoAlpha = await store.read("repo-alpha");
    const hydratedSingle = hydratedRepoAlpha.items.find(i => i.id === ids.tSingleRepoBoard);
    expect(hydratedSingle?.poolId).toBe("pool-alpha-only");
    expect(hydratedSingle?.repoId).toBe("repo-alpha");

    // 3. Second execution is strictly idempotent: zero changes, no redundant backup, no extra revision bump.
    const revBeforeSecond = (
      db.prepare("SELECT revision FROM boards WHERE project_id = ?").get(INBOX_PROJECT_ID) as { revision: number }
    ).revision;
    const second = await runLegacyTaskCleanup(root, { dryRun: false });
    expect(second.changedTasksCount).toBe(0);
    expect(second.snapshotCleanedCount).toBe(0);
    expect(second.strippedRefsCount).toBe(0);
    expect(second.poolBackfilledCount).toBe(0);
    expect(second.repoBackfilledCount).toBe(0);
    expect(second.affectedBoards).toEqual([]);
    expect(second.backupPath).toBeNull();
    const revAfterSecond = (
      db.prepare("SELECT revision FROM boards WHERE project_id = ?").get(INBOX_PROJECT_ID) as { revision: number }
    ).revision;
    expect(revAfterSecond).toBe(revBeforeSecond);

    store.close();
  });

  it("handles missing sqlite file cleanly without creating an empty database", async () => {
    const emptyDir = await makeTempDir("pn-legacy-empty-");
    const report = await runLegacyTaskCleanup(emptyDir, { dryRun: false });
    expect(report.scannedTasks).toBe(0);
    expect(report.changedTasksCount).toBe(0);
    expect(report.backupPath).toBeNull();
    expect(existsSync(unifiedDbPath(emptyDir))).toBe(false);
  });

  it("exposes `notes cleanup` CLI defaulting to dry-run and supporting --apply, --no-backup, --json, and --help", async () => {
    const { root, store } = await seedLegacyFixture();
    const output: string[] = [];
    const deps: CliDeps = {
      store,
      loadProjects: async () => [],
      stdout: text => { output.push(text); },
      readStdin: async () => "",
      cwd: root,
      env: {},
    };
    const run = async (...argv: string[]) => {
      output.length = 0;
      const code = await runCli(argv, deps);
      return { code, text: output.join("") };
    };

    // Help
    const help = await run("cleanup", "--help");
    expect(help.code).toBe(0);
    expect(help.text).toContain("notes cleanup");

    // Default (no --apply) is dry-run and writes nothing
    const dryCli = await run("cleanup", "--json");
    expect(dryCli.code).toBe(0);
    const dryData = JSON.parse(dryCli.text);
    expect(dryData.dryRun).toBe(true);
    expect(dryData.changedTasksCount).toBeGreaterThan(0);
    expect(dryData.backupPath).toBeNull();

    // --apply --no-backup applies changes without writing a backup file
    const applyCli = await run("cleanup", "--apply", "--no-backup", "--json");
    expect(applyCli.code).toBe(0);
    const applyData = JSON.parse(applyCli.text);
    expect(applyData.dryRun).toBe(false);
    expect(applyData.backupPath).toBeNull();
    expect(applyData.snapshotCleanedCount).toBe(3);
    expect(applyData.poolBackfilledCount).toBe(5);

    // Re-running --apply reports 0 changes
    const rerunCli = await run("cleanup", "--apply", "--json");
    expect(rerunCli.code).toBe(0);
    const rerunData = JSON.parse(rerunCli.text);
    expect(rerunData.changedTasksCount).toBe(0);
    expect(rerunData.affectedBoards).toEqual([]);

    store.close();
  });

  it("preserves legitimate docs under repo cache/ dirs while stripping .cache and /tmp scratch files", async () => {
    const dir = await makeTempDir("pn-legacy-cache-dir-");
    const store = new BoardStore(dir);
    const created = await store.write({
      projectId: INBOX_PROJECT_ID,
      requestId: "seed-cache-doc-001",
      operation: {
        type: "create",
        fields: {
          kind: "task",
          title: "Cache Architecture Docs Task",
          body: "",
          status: "doing",
          priority: "normal",
          pinned: false,
        },
      },
    });
    const db = openUnifiedDb(dir);
    db.prepare("UPDATE tasks SET snapshot_json = ? WHERE id = ?").run(
      JSON.stringify({
        updatedAt: "2026-12-30T01:00:00.000Z",
        authorityRefs: [
          "docs/cache/architecture.md",
          "spec/cache/api.yaml",
          ".cache/generated/notes.md",
          "/tmp/scratch-draft.md",
          "scratch/temp-plan.md",
        ],
      }),
      created.itemId,
    );

    const report = await runLegacyTaskCleanup(dir, { dryRun: false, backup: false });
    expect(report.snapshotCleanedCount).toBe(1);
    expect(report.strippedRefsCount).toBe(3);

    const readAfter = await store.getItemsByIds([created.itemId]);
    expect(readAfter.get(created.itemId)?.item.snapshot?.authorityRefs).toEqual([
      "docs/cache/architecture.md",
      "spec/cache/api.yaml",
    ]);
    store.close();
  });

  it("never moves tasks explicitly assigned to a named __inbox__ project while still backfilling pool_id IS NULL tasks", async () => {
    const dir = await makeTempDir("pn-legacy-named-inbox-");
    const store = new BoardStore(dir);
    const now = "2026-12-30T01:00:00.000Z";
    const db = openUnifiedDb(dir);
    db.prepare(
      "INSERT OR REPLACE INTO projects (id, name, color, sort_order, repo_ids_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).run(INBOX_PROJECT_ID, "AI伴学", "blue", 0, JSON.stringify(["prj_matey"]), now, now);
    db.prepare(
      "INSERT OR REPLACE INTO projects (id, name, color, sort_order, repo_ids_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).run("pool:matey", "matey-server", "rose", 1, JSON.stringify(["prj_matey"]), now, now);

    const assignedToNamedInbox = await store.write({
      projectId: "prj_matey",
      requestId: "seed-named-inbox-1",
      operation: {
        type: "create",
        fields: { kind: "task", title: "Belongs to AI伴学", body: "", status: "doing", priority: "normal", pinned: false, poolId: INBOX_PROJECT_ID },
      },
    });
    const trulyUnassigned = await store.write({
      projectId: "prj_matey",
      requestId: "seed-named-inbox-2",
      operation: {
        type: "create",
        fields: { kind: "task", title: "Truly Unassigned Repo Task", body: "", status: "doing", priority: "normal", pinned: false, poolId: null },
      },
    });
    // Force pool_id to '__inbox__' vs NULL in SQLite to mirror live DB state.
    db.prepare("UPDATE tasks SET pool_id = ? WHERE id = ?").run(INBOX_PROJECT_ID, assignedToNamedInbox.itemId);
    db.prepare("UPDATE tasks SET pool_id = NULL WHERE id = ?").run(trulyUnassigned.itemId);

    const report = await runLegacyTaskCleanup(dir, { dryRun: false, backup: false });
    expect(report.poolBackfilledCount).toBe(1);
    const afterMap = await store.getItemsByIds([assignedToNamedInbox.itemId, trulyUnassigned.itemId]);
    expect(afterMap.get(assignedToNamedInbox.itemId)?.item.poolId).toBe(INBOX_PROJECT_ID);
    expect(afterMap.get(trulyUnassigned.itemId)?.item.poolId).toBe("pool:matey");
    store.close();
  });
});
