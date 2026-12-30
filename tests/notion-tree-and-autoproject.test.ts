import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  alreadyBoundIdempotentGuard,
  createDefaultAutoBindGuards,
  createDefaultPoolTargetResolvers,
  ensureSpaceProject,
  evaluateAutoBindGuards,
  explicitTargetPoolResolver,
  gitRepoPoolTargetResolver,
  heuristicPoolTargetResolver,
  managedOrInternalPathGuard,
  resolvePoolTargetChain,
  resolveSpaceProjectAction,
  syncWorkspaceTaskStatsMetadata,
  taskPoolTargetResolver,
  userUnassignedGuard,
} from "../server/auto-project";
import { LaunchService, LaunchStore } from "../server/launch";
import { LinkStore } from "../server/links";
import { PromptStore } from "../server/prompt-store";
import { WorkspaceStateBus } from "../server/state-bus";
import { BoardStore } from "../server/store";
import { TaxonomyStore, applyTaxonomyOperation } from "../server/taxonomy";
import { closeUnifiedDb, openUnifiedDb } from "../server/unified-db";
import { INBOX_PROJECT_ID } from "../shared/schema";
import { PROJECT_ACTION_TIMELINE_KIND, WORKSPACE_META_KEYS } from "../shared/space-checklist-schema";
import {
  ancestorChain,
  buildWorkTree,
  collectDescendantIds,
  computeDemoteParent,
  computePromoteParent,
  flattenWorkTree,
  indexWorkTreeRollups,
  wouldCreateCycle,
  type WorkTreeItemLike,
} from "../shared/tree";

const tempDirs: string[] = [];
const openStores: BoardStore[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (openStores.length) openStores.pop()!.close();
  closeUnifiedDb();
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("1. shared/tree.ts: 4-level WorkNode tree, Rollup %, cycle detection, promote/demote, ancestorChain & folding", () => {
  const makeNode = (
    id: string,
    parentId: string | null,
    status: WorkTreeItemLike["status"],
    extra: Partial<WorkTreeItemLike> = {},
  ): WorkTreeItemLike => ({
    id,
    parentId,
    status,
    priority: "normal",
    pinned: false,
    updatedAt: "2026-12-25T10:00:00.000Z",
    ...extra,
  });

  it("builds a 4-level tree with accurate recursive rollups, ancestorChain, and DFS folding via flattenWorkTree", () => {
    // Tree structure:
    // l0 (doing)
    // ├─ l1a (doing)
    // │  ├─ l2a (todo)
    // │  │  ├─ l3a (done)
    // │  │  └─ l3b (doing)
    // │  └─ l2b (inbox)
    // └─ l1b (done)
    const items: WorkTreeItemLike[] = [
      makeNode("l0", null, "doing"),
      makeNode("l1a", "l0", "doing"),
      makeNode("l1b", "l0", "done"),
      makeNode("l2a", "l1a", "todo"),
      makeNode("l2b", "l1a", "inbox"),
      makeNode("l3a", "l2a", "done"),
      makeNode("l3b", "l2a", "doing"),
    ];

    const roots = buildWorkTree(items);
    expect(roots).toHaveLength(1);
    const r0 = roots[0]!;
    expect(r0.depth).toBe(0);
    expect(r0.ancestorIds).toEqual([]);
    // 6 descendants total: 2 done (l1b, l3a), 2 doing (l1a, l3b), 1 todo (l2a), 1 inbox (l2b) => 2/6 = 33%
    expect(r0.rollup).toEqual({
      totalDescendants: 6,
      doneDescendants: 2,
      doingDescendants: 2,
      todoDescendants: 1,
      inboxDescendants: 1,
      progressPct: 33,
      hasActiveDescendant: true,
    });

    const r1a = r0.children.find(n => n.item.id === "l1a")!;
    expect(r1a.depth).toBe(1);
    expect(r1a.ancestorIds).toEqual(["l0"]);
    // 4 descendants under l1a: l2a(todo), l2b(inbox), l3a(done), l3b(doing) => 1/4 = 25%
    expect(r1a.rollup).toEqual({
      totalDescendants: 4,
      doneDescendants: 1,
      doingDescendants: 1,
      todoDescendants: 1,
      inboxDescendants: 1,
      progressPct: 25,
      hasActiveDescendant: true,
    });

    const r2a = r1a.children.find(n => n.item.id === "l2a")!;
    expect(r2a.depth).toBe(2);
    expect(r2a.ancestorIds).toEqual(["l0", "l1a"]);
    // 2 descendants under l2a: l3a(done), l3b(doing) => 1/2 = 50%
    expect(r2a.rollup).toEqual({
      totalDescendants: 2,
      doneDescendants: 1,
      doingDescendants: 1,
      todoDescendants: 0,
      inboxDescendants: 0,
      progressPct: 50,
      hasActiveDescendant: true,
    });

    const r3a = r2a.children.find(n => n.item.id === "l3a")!;
    expect(r3a.depth).toBe(3);
    expect(r3a.ancestorIds).toEqual(["l0", "l1a", "l2a"]);
    expect(r3a.rollup.progressPct).toBe(0);
    expect(r3a.rollup.hasActiveDescendant).toBe(false);

    // indexWorkTreeRollups matches every node's rollup
    const rollupIndex = indexWorkTreeRollups(items);
    expect(rollupIndex.get("l0")?.progressPct).toBe(33);
    expect(rollupIndex.get("l2a")?.progressPct).toBe(50);

    // ancestorChain returns ordered top-down ancestors excluding self
    expect(ancestorChain(items, "l3a").map(n => n.id)).toEqual(["l0", "l1a", "l2a"]);
    expect(ancestorChain(items, "l0")).toEqual([]);

    // collectDescendantIds collects all 6 descendants of l0
    expect([...collectDescendantIds(items, "l0")].sort()).toEqual(["l1a", "l1b", "l2a", "l2b", "l3a", "l3b"]);

    // flattenWorkTree respects collapsedIds (collapsing l1a hides l2a, l2b, l3a, l3b while keeping l1b visible)
    const expanded = flattenWorkTree(roots);
    expect(expanded).toHaveLength(7);
    const collapsed = flattenWorkTree(roots, new Set(["l1a"]));
    expect(collapsed.map(n => n.item.id)).toEqual(["l0", "l1a", "l1b"]);
  });

  it("detects self/deep cycles, computes promote & demote parents, and never drops cyclic or dangling nodes in buildWorkTree", () => {
    const items: WorkTreeItemLike[] = [
      makeNode("a", null, "doing"),
      makeNode("b", "a", "todo"),
      makeNode("c", "b", "todo"),
      makeNode("d", "c", "todo"),
      makeNode("sib", null, "todo"),
    ];

    // wouldCreateCycle guards self, direct, and deep 4-node cycles while allowing valid reparents
    expect(wouldCreateCycle(items, "a", "a")).toBe(true);
    expect(wouldCreateCycle(items, "a", "b")).toBe(true);
    expect(wouldCreateCycle(items, "a", "d")).toBe(true);
    expect(wouldCreateCycle(items, "b", "d")).toBe(true);
    expect(wouldCreateCycle(items, "d", "sib")).toBe(false);
    expect(wouldCreateCycle(items, "d", null)).toBe(false);

    // computePromoteParent walks up 1 level; root returns undefined
    expect(computePromoteParent(items, "d")).toBe("b");
    expect(computePromoteParent(items, "b")).toBeNull();
    expect(computePromoteParent(items, "a")).toBeUndefined();

    // computeDemoteParent nests under preceding sibling or explicit targetSiblingId
    expect(computeDemoteParent(items, "sib", { orderedSiblingIds: ["a", "sib"] })).toBe("a");
    expect(computeDemoteParent(items, "a", { orderedSiblingIds: ["a", "sib"] })).toBeNull();
    expect(computeDemoteParent(items, "sib", { targetSiblingId: "d" })).toBe("d");
    expect(computeDemoteParent(items, "a", { targetSiblingId: "d" })).toBeNull(); // cycle rejected
    expect(computeDemoteParent(items, "a", { targetSiblingId: "a" })).toBeNull(); // self rejected

    // buildWorkTree resilience: corrupted cycle + dangling parent never disappear
    const corrupted: WorkTreeItemLike[] = [
      makeNode("cyc1", "cyc2", "todo"),
      makeNode("cyc2", "cyc1", "todo"),
      makeNode("orphan", "missing-id", "doing"),
    ];
    const safeRoots = buildWorkTree(corrupted);
    expect(safeRoots.map(r => r.item.id).sort()).toEqual(["cyc1", "cyc2", "orphan"]);
  });
});

describe("2. PromptStore: SQLite WAL v2 CRUD, expectedRevision guard & requestId idempotency", () => {
  it("supports full CRUD purely via PromptStore in SQLite WAL v2 and rejects kind='prompt' writes on BoardStore", async () => {
    const root = await makeTempDir("pn-prompts-");
    const boards = new BoardStore(path.join(root, "boards"));
    openStores.push(boards);

    // SQLite v2 hard invariant: prompts must go through PromptStore, never BoardStore.
    await expect(
      boards.write({
        projectId: INBOX_PROJECT_ID,
        requestId: "reject-board-prompt-1",
        operation: {
          type: "create",
          fields: {
            kind: "prompt",
            title: "Disallowed Board Prompt",
            body: "",
            status: "todo",
            priority: "normal",
            pinned: false,
          },
        },
      }),
    ).rejects.toThrow("PromptStore");

    const store = new PromptStore(root);
    expect((await store.read()).prompts).toEqual([]);

    // Idempotent create with requestId
    const createInput = {
      requestId: "prompt-create-idem-1",
      operation: {
        type: "create" as const,
        fields: { title: "Release Notes", body: "Summarize {{version}}", tags: ["release"], pinned: false },
      },
    };
    const created = await store.write(createInput);
    expect(created.replayed).toBe(false);
    const replayed = await store.write(createInput);
    expect(replayed.replayed).toBe(true);
    expect(replayed.promptId).toBe(created.promptId);

    // Reusing requestId for a different payload throws
    await expect(
      store.write({
        requestId: "prompt-create-idem-1",
        operation: { type: "create", fields: { title: "Conflicting Prompt", body: "x", tags: [], pinned: false } },
      }),
    ).rejects.toThrow();

    // Reopened PromptStore sees persisted SQLite state without JSON mirrors
    const reopened = new PromptStore(root);
    const updated = await reopened.write({
      requestId: "prompt-update-001",
      operation: { type: "update", id: created.promptId, expectedRevision: 1, fields: { pinned: true, title: "Release Notes v2" } },
    });
    expect(updated.file.prompts.find(p => p.id === created.promptId)).toMatchObject({
      title: "Release Notes v2",
      pinned: true,
      revision: 2,
    });
    await expect(
      reopened.write({
        requestId: "prompt-update-stale",
        operation: { type: "update", id: created.promptId, expectedRevision: 1, fields: { title: "Stale" } },
      }),
    ).rejects.toThrow();

    await reopened.write({
      requestId: "prompt-delete-001",
      operation: { type: "delete", id: created.promptId, expectedRevision: 2 },
    });
    expect((await reopened.get(created.promptId))?.deletedAt).not.toBeNull();

    await reopened.write({
      requestId: "prompt-restore-001",
      operation: { type: "restore", id: created.promptId, expectedRevision: 3 },
    });
    expect((await reopened.get(created.promptId))?.deletedAt).toBeNull();

    await reopened.write({
      requestId: "prompt-delete-002",
      operation: { type: "delete", id: created.promptId, expectedRevision: 4 },
    });
    await reopened.write({
      requestId: "prompt-purge-001",
      operation: { type: "purge", id: created.promptId, expectedRevision: 5 },
    });
    expect(await reopened.get(created.promptId)).toBeNull();
  });
});

describe("3. auto-project.ts: concurrent pool dedup, Git worktree main repo recognition, high/low tiered switch cards & actions", () => {
  async function makeAutoProjectFixture() {
    const root = await makeTempDir("pn-autoproj-");
    const boards = new BoardStore(path.join(root, "boards"));
    openStores.push(boards);
    const taxonomy = new TaxonomyStore(root);
    const links = new LinkStore({ file: path.join(root, "links.json") });
    const stateBus = new WorkspaceStateBus();

    const wsMeta = new Map<string, Record<string, unknown>>();
    const appendedCards: Array<Record<string, unknown>> = [];
    const paseo = {
      workspaces: {
        list: vi.fn(async () => ({ entries: [] })),
        ref: vi.fn((id: string) => ({
          setMetadata: vi.fn(async (patch: Record<string, unknown>) => {
            const next = { ...(wsMeta.get(id) ?? {}) };
            for (const [k, v] of Object.entries(patch)) {
              if (v === null) delete next[k];
              else next[k] = v;
            }
            wsMeta.set(id, next);
          }),
        })),
      },
      agents: {
        list: vi.fn(async () => ({ entries: [] })),
        ref: vi.fn((_agentId: string) => ({
          timeline: {
            append: vi.fn(async (item: Record<string, unknown>) => {
              appendedCards.push(item);
              return { seq: appendedCards.length };
            }),
          },
        })),
      },
      projects: { list: vi.fn(async () => ({ projects: [] })) },
    };

    return { root, boards, taxonomy, links, stateBus, wsMeta, appendedCards, paseo };
  }

  it("never silently creates pools when unmatched (AC-D3), rejects wks_* IDs, and deduplicates concurrent Space-open bindings to an existing pool", async () => {
    const { boards, taxonomy, links, stateBus, wsMeta, paseo } = await makeAutoProjectFixture();
    const deps = { taxonomy, links, boards, stateBus };

    // 1. With no existing matching pool, automatic calls keep Space unassigned (`poolId: null`) and create 0 pools.
    const unmatched = await ensureSpaceProject(deps, {
      workspaceId: "wks_race",
      repoId: "prj_payments",
      cwd: "/srv/repos/acme-payments",
      workspaceName: "New Chat",
      confidence: "high",
      emitCard: false,
      paseo,
    });
    expect(unmatched).toMatchObject({ status: "skipped", poolId: null, createdPool: false });
    expect((await taxonomy.read()).pools).toHaveLength(0);

    // Raw wks_* workspace IDs (even short ones or explicitly supplied as `name`) must NEVER become project pools.
    for (const badName of ["wks_1a", "wks_abc123", "wks_836f92fb74b33341", "tmp"]) {
      const blocked = await ensureSpaceProject(deps, {
        workspaceId: "wks_bad",
        name: badName,
        emitCard: false,
        paseo,
      });
      expect(blocked).toMatchObject({ status: "skipped", poolId: null, createdPool: false });
    }
    expect((await taxonomy.read()).pools).toHaveLength(0);

    // 2. Once a real pool exists for `prj_payments`, concurrent Space-open calls bind cleanly without duplicating pools.
    const seeded = await taxonomy.write(0, v => applyTaxonomyOperation(v, { type: "pool.create", name: "acme-payments", color: "blue" }));
    const seededId = seeded.pools[0]!.id;
    await taxonomy.write(seeded.revision, v => applyTaxonomyOperation(v, { type: "pool.update", id: seededId, repoIds: ["prj_payments"] }));

    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        ensureSpaceProject(deps, {
          workspaceId: "wks_race",
          repoId: "prj_payments",
          cwd: "/srv/repos/acme-payments",
          workspaceName: "New Chat",
          confidence: "high",
          emitCard: false,
          paseo,
        }),
      ),
    );

    const tax = await taxonomy.read();
    expect(tax.pools).toHaveLength(1);
    expect(tax.pools[0]).toMatchObject({ name: "acme-payments", repoIds: ["prj_payments"] });
    const poolId = tax.pools[0]!.id;
    expect(results.every(r => r.poolId === poolId)).toBe(true);
    expect(results.every(r => !r.createdPool)).toBe(true);
    expect(await links.spaceProjectOf("wks_race")).toBe(poolId);
    expect(wsMeta.get("wks_race")?.[WORKSPACE_META_KEYS.POOL_ID]).toBe(poolId);
  });

  it("matches existing pool via .git worktree main repository name without silently creating new pools for unmatched/tmp workspaces", async () => {
    const { root, boards, taxonomy, links, stateBus, paseo } = await makeAutoProjectFixture();
    const deps = { taxonomy, links, boards, stateBus };

    // Simulate Paseo worktree under `<root>/.paseo/worktrees/0wqe3gi8/meek-badger` whose `.git` file points at a real
    // non-tmp main repository (`/srv/repos/real-checkout-repo/.git/worktrees/meek-badger`).
    const fakeWorktreeCwd = path.join(root, ".paseo", "worktrees", "0wqe3gi8", "meek-badger");
    await mkdir(fakeWorktreeCwd, { recursive: true });
    await writeFile(
      path.join(fakeWorktreeCwd, ".git"),
      "gitdir: /srv/repos/real-checkout-repo/.git/worktrees/meek-badger\n",
      "utf8",
    );

    // Without an existing pool named `real-checkout-repo`, stays unassigned (AC-D3: zero silent pool creation).
    const beforePool = await ensureSpaceProject(deps, {
      workspaceId: "wks_wt",
      cwd: fakeWorktreeCwd,
      workspaceName: "新对话",
      emitCard: false,
      paseo,
    });
    expect(beforePool).toMatchObject({ status: "skipped", poolId: null, createdPool: false });

    // Once the user creates the project pool, `.git` worktree resolution matches and binds to it automatically.
    await taxonomy.write(0, v => applyTaxonomyOperation(v, { type: "pool.create", name: "real-checkout-repo", color: "green" }));
    const res = await ensureSpaceProject(deps, {
      workspaceId: "wks_wt",
      cwd: fakeWorktreeCwd,
      workspaceName: "新对话",
      emitCard: false,
      paseo,
    });
    expect(res).toMatchObject({
      status: "bound",
      poolName: "real-checkout-repo",
      createdPool: false,
    });

    // Temp scratch directory with placeholder name must be skipped cleanly (never creates junk pools).
    const skipped = await ensureSpaceProject(deps, {
      workspaceId: "wks_scratch",
      cwd: "/tmp/notes-deadbeef",
      workspaceName: "New Chat",
      emitCard: false,
      paseo,
    });
    expect(skipped).toMatchObject({ status: "skipped", poolId: null, createdPool: false });
  });

  it("handles high-confidence switch (applied card + task migration + undo) and low-confidence proposal (confirm / switch / dismiss)", async () => {
    const { boards, taxonomy, links, stateBus, wsMeta, appendedCards, paseo } = await makeAutoProjectFixture();
    const deps = { taxonomy, links, boards, stateBus };

    // Seed Pool Alpha and bind wks_mid to it with 2 tasks: 1 unlocked, 1 with lockedFields=["poolId"]
    const tax0 = await taxonomy.write(0, v => applyTaxonomyOperation(v, { type: "pool.create", name: "Pool Alpha", color: "blue" }));
    const poolAlpha = tax0.pools[0]!;
    await links.setSpaceProject("wks_mid", poolAlpha.id);

    const unlockedTask = await boards.write({
      projectId: INBOX_PROJECT_ID,
      requestId: "mid-task-unlocked",
      operation: {
        type: "create",
        fields: { kind: "task", title: "Unlocked Space Task", body: "", status: "doing", priority: "normal", pinned: false, poolId: poolAlpha.id },
      },
    });
    const lockedTask = await boards.write({
      projectId: INBOX_PROJECT_ID,
      requestId: "mid-task-locked",
      operation: {
        type: "create",
        fields: {
          kind: "task",
          title: "Pinned-Pool Task",
          body: "",
          status: "todo",
          priority: "normal",
          pinned: false,
          poolId: poolAlpha.id,
          lockedFields: ["poolId"],
        },
      },
    });
    await links.link({ relation: "space_task", fromType: "space", fromId: "wks_mid", toType: "task", toId: unlockedTask.itemId });
    await links.link({ relation: "space_task", fromType: "space", fromId: "wks_mid", toType: "task", toId: lockedTask.itemId });

    // A. High-confidence switch -> creates Pool Beta immediately, migrates ONLY unlocked task, appends `applied` card
    const switched = await ensureSpaceProject(deps, {
      workspaceId: "wks_mid",
      name: "Pool Beta",
      confidence: "high",
      reason: "Moved work into Beta service",
      migrateSpaceTasks: true,
      agentId: "ag_mid",
      emitCard: true,
      paseo,
    });
    expect(switched).toMatchObject({
      status: "created_and_switched",
      poolName: "Pool Beta",
      previousPoolId: poolAlpha.id,
      previousPoolName: "Pool Alpha",
      createdPool: true,
      migratedTasks: 1,
      cardAppended: true,
    });
    const poolBetaId = switched.poolId!;
    expect((await boards.getItem(unlockedTask.itemId))?.item.poolId).toBe(poolBetaId);
    expect((await boards.getItem(lockedTask.itemId))?.item.poolId).toBe(poolAlpha.id);
    expect(wsMeta.get("wks_mid")?.[WORKSPACE_META_KEYS.POOL_ID]).toBe(poolBetaId);
    expect(appendedCards[0]).toMatchObject({
      type: "plugin",
      kind: PROJECT_ACTION_TIMELINE_KIND,
      version: 1,
      data: {
        mode: "applied",
        kind: "create_and_switch_pool",
        targetPoolId: poolBetaId,
        targetPoolName: "Pool Beta",
        previousPoolId: poolAlpha.id,
        migratedTasks: 1,
      },
    });

    // Undo reverts Space binding + metadata + unlocked task back to Pool Alpha!
    const undone = await resolveSpaceProjectAction(deps, {
      workspaceId: "wks_mid",
      operation: "undo",
      previousPoolId: poolAlpha.id,
      migrateSpaceTasks: true,
      paseo,
    });
    expect(undone).toMatchObject({ ok: true, poolId: poolAlpha.id, poolName: "Pool Alpha", migratedTasks: 1 });
    expect(await links.spaceProjectOf("wks_mid")).toBe(poolAlpha.id);
    expect(wsMeta.get("wks_mid")?.[WORKSPACE_META_KEYS.POOL_ID]).toBe(poolAlpha.id);
    expect((await boards.getItem(unlockedTask.itemId))?.item.poolId).toBe(poolAlpha.id);

    // B. Low-confidence mid-session switch -> zero mutation, emits `proposal` card
    const proposed = await ensureSpaceProject(deps, {
      workspaceId: "wks_mid",
      name: "Pool Gamma",
      confidence: "low",
      reason: "Possible cross-domain work",
      migrateSpaceTasks: true,
      agentId: "ag_mid",
      emitCard: true,
      paseo,
    });
    expect(proposed).toMatchObject({
      status: "proposed",
      poolId: poolAlpha.id,
      poolName: "Pool Alpha",
      createdPool: false,
      migratedTasks: 0,
      cardAppended: true,
    });
    expect((await taxonomy.read()).pools.some(p => p.name === "Pool Gamma")).toBe(false);
    expect(appendedCards[1]).toMatchObject({
      kind: PROJECT_ACTION_TIMELINE_KIND,
      data: {
        mode: "proposal",
        kind: "create_and_switch_pool",
        targetPoolId: null,
        targetPoolName: "Pool Gamma",
        previousPoolId: poolAlpha.id,
      },
    });

    // dismiss makes zero changes
    const dismissed = await resolveSpaceProjectAction(deps, { workspaceId: "wks_mid", operation: "dismiss", paseo });
    expect(dismissed).toMatchObject({ ok: true, poolId: poolAlpha.id, createdPool: false, migratedTasks: 0 });

    // confirm creates Pool Gamma, binds Space, and migrates unlocked task
    const confirmed = await resolveSpaceProjectAction(deps, {
      workspaceId: "wks_mid",
      operation: "confirm",
      targetPoolName: "Pool Gamma",
      migrateSpaceTasks: true,
      paseo,
    });
    expect(confirmed).toMatchObject({ ok: true, poolName: "Pool Gamma", createdPool: true, migratedTasks: 1 });
    expect(await links.spaceProjectOf("wks_mid")).toBe(confirmed.poolId);
    expect((await boards.getItem(unlockedTask.itemId))?.item.poolId).toBe(confirmed.poolId);

    // switch moves directly to existing Pool Beta and migrates unlocked task
    const switchedToBeta = await resolveSpaceProjectAction(deps, {
      workspaceId: "wks_mid",
      operation: "switch",
      targetPoolId: poolBetaId,
      migrateSpaceTasks: true,
      paseo,
    });
    expect(switchedToBeta).toMatchObject({ ok: true, poolId: poolBetaId, poolName: "Pool Beta", createdPool: false, migratedTasks: 1 });
    expect((await boards.getItem(unlockedTask.itemId))?.item.poolId).toBe(poolBetaId);

    // syncWorkspaceTaskStatsMetadata computes accurate counts and writes TASK_STATS metadata
    const stats = await syncWorkspaceTaskStatsMetadata({ boards, links }, paseo, "wks_mid");
    expect(stats).toMatchObject({ active: 2, doing: 1, done: 0, inbox: 0, designs: 0 });
    expect(wsMeta.get("wks_mid")?.[WORKSPACE_META_KEYS.TASK_STATS]).toMatchObject({ active: 2, doing: 1, done: 0 });
  });

  it("emits migrateSpaceTasks=false on first auto_create_pool so late undo never wipes subsequent Space tasks, and scopes migrations away from third-project tasks", async () => {
    const { boards, taxonomy, links, stateBus, appendedCards, paseo } = await makeAutoProjectFixture();
    const launchOnlyTaskIds: string[] = [];
    const deps = {
      taxonomy,
      links,
      boards,
      launches: { taskIdsForWorkspace: async (wsId: string) => (wsId === "wks_safe" ? launchOnlyTaskIds : []) },
      stateBus,
    };

    // 1. First-time auto_create_pool on an unbound Space must emit migrateSpaceTasks: false on the card.
    const firstBind = await ensureSpaceProject(deps, {
      workspaceId: "wks_first",
      name: "Project Origin",
      confidence: "high",
      migrateSpaceTasks: true,
      agentId: "ag_first",
      emitCard: true,
      paseo,
    });
    expect(firstBind).toMatchObject({
      status: "created_and_bound",
      poolName: "Project Origin",
      createdPool: true,
      migratedTasks: 0,
      cardAppended: true,
    });
    const firstCardData = (appendedCards[0] as { data: Record<string, unknown> }).data;
    expect(firstCardData).toMatchObject({
      kind: "auto_create_pool",
      migrateSpaceTasks: false,
      previousPoolId: null,
    });

    // Later, the user creates a task inside wks_first under Project Origin, then clicks Undo on the old card.
    const laterTask = await boards.write({
      projectId: INBOX_PROJECT_ID,
      requestId: "first-later-task",
      operation: {
        type: "create",
        fields: { kind: "task", title: "Created After Bind", body: "", status: "doing", priority: "normal", pinned: false, poolId: firstBind.poolId },
      },
    });
    await links.link({ relation: "space_task", fromType: "space", fromId: "wks_first", toType: "task", toId: laterTask.itemId });

    const undoneFirst = await resolveSpaceProjectAction(deps, {
      workspaceId: "wks_first",
      operation: "undo",
      previousPoolId: firstCardData.previousPoolId as string | null,
      migrateSpaceTasks: firstCardData.migrateSpaceTasks as boolean,
      paseo,
    });
    expect(undoneFirst).toMatchObject({ ok: true, poolId: null, migratedTasks: 0 });
    expect(await links.spaceProjectOf("wks_first")).toBeNull();
    // Subsequent task MUST keep its poolId intact!
    expect((await boards.getItem(laterTask.itemId))?.item.poolId).toBe(firstBind.poolId);

    // 2. Switching Pool A -> Pool B migrates Pool A, null, and launch-only Pool A tasks,
    //    but NEVER touches a referenced third-project (Pool C) task in the same Space!
    const t1 = await taxonomy.read();
    const t2 = await taxonomy.write(t1.revision, v => applyTaxonomyOperation(v, { type: "pool.create", name: "Pool A", color: "blue" }));
    const t3 = await taxonomy.write(t2.revision, v => applyTaxonomyOperation(v, { type: "pool.create", name: "Pool B", color: "green" }));
    const t4 = await taxonomy.write(t3.revision, v => applyTaxonomyOperation(v, { type: "pool.create", name: "Pool C", color: "amber" }));
    const poolA = t4.pools.find(p => p.name === "Pool A")!;
    const poolB = t4.pools.find(p => p.name === "Pool B")!;
    const poolC = t4.pools.find(p => p.name === "Pool C")!;

    await links.setSpaceProject("wks_safe", poolA.id);
    const taskA = await boards.write({
      projectId: INBOX_PROJECT_ID,
      requestId: "safe-task-a",
      operation: { type: "create", fields: { kind: "task", title: "Task A", body: "", status: "doing", priority: "normal", pinned: false, poolId: poolA.id } },
    });
    const taskUnassigned = await boards.write({
      projectId: INBOX_PROJECT_ID,
      requestId: "safe-task-null",
      operation: { type: "create", fields: { kind: "task", title: "Task Unassigned", body: "", status: "todo", priority: "normal", pinned: false, poolId: null } },
    });
    const taskRefC = await boards.write({
      projectId: INBOX_PROJECT_ID,
      requestId: "safe-task-c",
      operation: { type: "create", fields: { kind: "task", title: "Reference Pool C Task", body: "", status: "todo", priority: "normal", pinned: false, poolId: poolC.id } },
    });
    const taskLaunchOnly = await boards.write({
      projectId: INBOX_PROJECT_ID,
      requestId: "safe-task-launch",
      operation: { type: "create", fields: { kind: "task", title: "Launch Journal Only Task", body: "", status: "doing", priority: "normal", pinned: false, poolId: poolA.id } },
    });
    await links.link({ relation: "space_task", fromType: "space", fromId: "wks_safe", toType: "task", toId: taskA.itemId });
    await links.link({ relation: "space_task", fromType: "space", fromId: "wks_safe", toType: "task", toId: taskUnassigned.itemId });
    await links.link({ relation: "space_task", fromType: "space", fromId: "wks_safe", toType: "task", toId: taskRefC.itemId });
    launchOnlyTaskIds.push(taskLaunchOnly.itemId);

    const switchedAB = await ensureSpaceProject(deps, {
      workspaceId: "wks_safe",
      poolId: poolB.id,
      confidence: "high",
      migrateSpaceTasks: true,
      agentId: "ag_safe",
      emitCard: true,
      paseo,
    });
    expect(switchedAB).toMatchObject({ status: "switched", poolId: poolB.id, previousPoolId: poolA.id, migratedTasks: 3 });
    expect((await boards.getItem(taskA.itemId))?.item.poolId).toBe(poolB.id);
    expect((await boards.getItem(taskUnassigned.itemId))?.item.poolId).toBe(poolB.id);
    expect((await boards.getItem(taskLaunchOnly.itemId))?.item.poolId).toBe(poolB.id);
    expect((await boards.getItem(taskRefC.itemId))?.item.poolId).toBe(poolC.id);

    // Undo switch moves ONLY current Pool B tasks back to Pool A, still never touching Pool C!
    const undoneAB = await resolveSpaceProjectAction(deps, {
      workspaceId: "wks_safe",
      operation: "undo",
      previousPoolId: poolA.id,
      migrateSpaceTasks: true,
      paseo,
    });
    expect(undoneAB).toMatchObject({ ok: true, poolId: poolA.id, migratedTasks: 3 });
    expect((await boards.getItem(taskA.itemId))?.item.poolId).toBe(poolA.id);
    expect((await boards.getItem(taskLaunchOnly.itemId))?.item.poolId).toBe(poolA.id);
    expect((await boards.getItem(taskRefC.itemId))?.item.poolId).toBe(poolC.id);

    // SQLite WAL v2 invariant: LinkStore.setSpaceProject atomically keeps workspaces.pool_id in sync.
    const db = openUnifiedDb(path.dirname(links.file));
    const wsRow = db.prepare("SELECT pool_id FROM workspaces WHERE workspace_id = ?").get("wks_safe") as { pool_id: string | null } | undefined;
    expect(wsRow?.pool_id).toBe(poolA.id);
  });

  it("evaluates AutoBindGuard[] specifications and resolves PoolTargetResolver[] chain in strict priority order", async () => {
    const { boards, taxonomy, links, stateBus } = await makeAutoProjectFixture();
    const deps = { taxonomy, links, boards, stateBus };

    const tax0 = await taxonomy.write(0, v => applyTaxonomyOperation(v, { type: "pool.create", name: "Explicit Pool", color: "blue" }));
    const tax1 = await taxonomy.write(tax0.revision, v => applyTaxonomyOperation(v, { type: "pool.create", name: "Task Pool", color: "green" }));
    const tax2 = await taxonomy.write(tax1.revision, v => applyTaxonomyOperation(v, { type: "pool.create", name: "Repo Pool", color: "amber" }));
    const repoPoolRaw = tax2.pools.find(p => p.name === "Repo Pool")!;
    const tax3 = await taxonomy.write(tax2.revision, v => applyTaxonomyOperation(v, { type: "pool.update", id: repoPoolRaw.id, repoIds: ["prj_repo"] }));
    const explicitPool = tax3.pools.find(p => p.name === "Explicit Pool")!;
    const taskPool = tax3.pools.find(p => p.name === "Task Pool")!;
    const repoPool = tax3.pools.find(p => p.name === "Repo Pool")!;

    // 1. AutoBindGuard[] specifications return explicit { allow: true } | { allow: false, reason }.
    expect(createDefaultAutoBindGuards().map(g => g.id)).toEqual([
      "user-unassigned",
      "already-bound-idempotent",
      "managed-or-internal-path",
    ]);
    const emptyWsCtx = { repoId: null, repoName: null, repoRootPath: null, workspaceDirectory: null, workspaceName: null, metadata: null };
    expect(userUnassignedGuard.evaluate({
      workspaceId: "wks_1",
      hasExplicitTarget: false,
      previousPool: null,
      wsCtx: { ...emptyWsCtx, metadata: { [WORKSPACE_META_KEYS.POOL_UNASSIGNED_BY_USER]: true } },
      resolvedRepoId: "prj_repo",
      resolvedCwd: "/srv/repos/app",
      gitRootName: null,
    })).toMatchObject({ allow: false, reason: "user_unassigned" });
    expect(alreadyBoundIdempotentGuard.evaluate({
      workspaceId: "wks_1",
      hasExplicitTarget: false,
      previousPool: repoPool,
      wsCtx: emptyWsCtx,
      resolvedRepoId: null,
      resolvedCwd: "/srv/repos/app",
      gitRootName: null,
    })).toMatchObject({ allow: false, reason: "already_bound" });
    expect(managedOrInternalPathGuard.evaluate({
      workspaceId: "wks_1",
      hasExplicitTarget: false,
      previousPool: null,
      wsCtx: emptyWsCtx,
      resolvedRepoId: null,
      resolvedCwd: "/home/geeyu/.paseo/workspaces/wks_1",
      gitRootName: null,
    })).toMatchObject({ allow: false, reason: "managed_or_internal_path" });
    expect(evaluateAutoBindGuards(createDefaultAutoBindGuards(), {
      workspaceId: "wks_1",
      hasExplicitTarget: false,
      previousPool: null,
      wsCtx: emptyWsCtx,
      resolvedRepoId: "prj_repo",
      resolvedCwd: "/srv/repos/app",
      gitRootName: null,
    })).toEqual({ allow: true });

    // 2. PoolTargetResolver[] Chain: explicit workspace link -> task pool -> git repo mapping -> heuristic match.
    const chain = createDefaultPoolTargetResolvers();
    expect(chain.map(r => r.id)).toEqual([
      "explicit-workspace-link",
      "task-pool",
      "git-repo-mapping",
      "heuristic-match",
    ]);

    const taskInPool = await boards.write({
      projectId: INBOX_PROJECT_ID,
      requestId: "chain-task-pool-1",
      operation: {
        type: "create",
        fields: { kind: "task", title: "Chain Task", body: "", status: "doing", priority: "normal", pinned: false, poolId: taskPool.id },
      },
    });
    await links.link({ relation: "space_task", fromType: "space", fromId: "wks_chain", toType: "task", toId: taskInPool.itemId });

    // (a) Explicit workspace metadata link wins over task pool & repo mapping
    const byExplicitWsLink = await resolvePoolTargetChain(chain, {
      deps,
      workspaceId: "wks_chain",
      pools: tax3.pools,
      explicitPoolId: null,
      explicitName: null,
      hasExplicitTarget: false,
      wsCtx: { ...emptyWsCtx, metadata: { [WORKSPACE_META_KEYS.POOL_ID]: explicitPool.id } },
      resolvedRepoId: "prj_repo",
      repoNameFromPaseo: "Repo Pool",
      gitRootName: null,
      cwdName: "heuristic-dir",
      resolvedWorkspaceName: null,
    });
    expect(byExplicitWsLink).toMatchObject({ matchedPool: explicitPool, source: "explicit_workspace_link" });

    // (b) Task pool wins over git repo mapping when no explicit link exists
    const byTaskPool = await resolvePoolTargetChain(chain, {
      deps,
      workspaceId: "wks_chain",
      pools: tax3.pools,
      explicitPoolId: null,
      explicitName: null,
      hasExplicitTarget: false,
      wsCtx: emptyWsCtx,
      resolvedRepoId: "prj_repo",
      repoNameFromPaseo: "Repo Pool",
      gitRootName: null,
      cwdName: "heuristic-dir",
      resolvedWorkspaceName: null,
    });
    expect(byTaskPool).toMatchObject({ matchedPool: taskPool, source: "task_pool" });

    // (c) Git repo mapping wins over heuristic match when no linked task pool exists
    const byGitRepo = await resolvePoolTargetChain([explicitTargetPoolResolver, taskPoolTargetResolver, gitRepoPoolTargetResolver, heuristicPoolTargetResolver], {
      deps,
      workspaceId: "wks_no_tasks",
      pools: tax3.pools,
      explicitPoolId: null,
      explicitName: null,
      hasExplicitTarget: false,
      wsCtx: emptyWsCtx,
      resolvedRepoId: "prj_repo",
      repoNameFromPaseo: null,
      gitRootName: null,
      cwdName: "heuristic-dir",
      resolvedWorkspaceName: null,
    });
    expect(byGitRepo).toMatchObject({ matchedPool: repoPool, source: "git_repo_mapping" });

    // (d) Heuristic fallback matches an existing pool by cwdName, and returns null (never synthesizing new pools) when unmatched
    const byHeuristicHit = await resolvePoolTargetChain(chain, {
      deps,
      workspaceId: "wks_no_tasks",
      pools: tax3.pools,
      explicitPoolId: null,
      explicitName: null,
      hasExplicitTarget: false,
      wsCtx: emptyWsCtx,
      resolvedRepoId: null,
      repoNameFromPaseo: null,
      gitRootName: null,
      cwdName: "Repo Pool",
      resolvedWorkspaceName: null,
    });
    expect(byHeuristicHit).toMatchObject({ matchedPool: repoPool, source: "heuristic_pool_match" });

    const byHeuristicMiss = await resolvePoolTargetChain(chain, {
      deps,
      workspaceId: "wks_no_tasks",
      pools: tax3.pools,
      explicitPoolId: null,
      explicitName: null,
      hasExplicitTarget: false,
      wsCtx: emptyWsCtx,
      resolvedRepoId: null,
      repoNameFromPaseo: null,
      gitRootName: null,
      cwdName: "brand-new-service",
      resolvedWorkspaceName: null,
    });
    expect(byHeuristicMiss).toBeNull();
  });
});

describe("4. LaunchService.records() SQLite execution_runs ledger + linkedWorkspaceIds & real bind/unbind cleanup", () => {
  it("separates real execution_runs from entity_links(space_task) without synthesizing link-* records and cleans both on unbind", async () => {
    const root = await makeTempDir("pn-launch-ledger-");
    const boards = new BoardStore(path.join(root, "boards"));
    openStores.push(boards);
    const links = new LinkStore({ file: path.join(root, "links.json") });
    const launchesDir = path.join(root, "launches");
    const launchStore = new LaunchStore(launchesDir);
    const launches = new LaunchService(boards, { list: async () => [] } as never, launchesDir, { links });

    const t1 = await boards.write({
      projectId: INBOX_PROJECT_ID,
      requestId: "ledger-task-1",
      operation: {
        type: "create",
        fields: { kind: "task", title: "Agent-created Task 1", body: "", status: "doing", priority: "normal", pinned: false },
      },
    });
    const t2 = await boards.write({
      projectId: INBOX_PROJECT_ID,
      requestId: "ledger-task-2",
      operation: {
        type: "create",
        fields: { kind: "task", title: "Agent-created Task 2", body: "", status: "todo", priority: "normal", pinned: false },
      },
    });

    // Link both tasks to wks_unified purely via entity_links(space_task) (zero execution_runs rows yet).
    await links.link({ relation: "space_task", fromType: "space", fromId: "wks_unified", toType: "task", toId: t1.itemId });
    await links.link({ relation: "space_task", fromType: "space", fromId: "wks_unified", toType: "task", toId: t2.itemId });

    // Unified ledger NEVER synthesizes fake link-* records; exposes clean linkedWorkspaceIdsByItem instead.
    const allRecs = await launches.records();
    expect(allRecs.records).toEqual([]);
    expect(allRecs.records.some(r => r.launchId.startsWith("link-"))).toBe(false);
    expect(allRecs.linkedWorkspaceIdsByItem).toEqual({
      [t1.itemId]: ["wks_unified"],
      [t2.itemId]: ["wks_unified"],
    });

    // When a real execution_run exists in SQLite for t1, records() surfaces it alongside linkedWorkspaceIds.
    await launchStore.upsert({
      launchId: "launch-real-t1",
      inputHash: "h-t1",
      stage: "started",
      workspaceId: "wks_unified",
      agentId: "ag_real_1",
      error: null,
      itemId: t1.itemId,
      sourceProjectId: INBOX_PROJECT_ID,
      createdAt: "2026-12-25T12:00:00.000Z",
      archivedAt: null,
    });
    const withReal = await launches.records();
    expect(withReal.records).toHaveLength(1);
    expect(withReal.records[0]).toMatchObject({
      launchId: "launch-real-t1",
      itemId: t1.itemId,
      agentId: "ag_real_1",
      workspaceId: "wks_unified",
    });

    // Per-item query for t2 returns empty execution_runs + clean linkedWorkspaceIds.
    const t2Ledger = await launches.records({ itemId: t2.itemId });
    expect(t2Ledger.records).toEqual([]);
    expect(t2Ledger.linkedWorkspaceIds).toEqual(["wks_unified"]);

    // Binding t2 to wks_bound creates a real bound execution_runs row + space_task edge; unbind() deletes both via SQLite.
    const mockPaseo = {
      workspaces: {
        list: vi.fn(async () => ({
          entries: [{ id: "wks_bound", name: "Bound Space", title: "Bound Space", status: "idle", projectId: null }],
        })),
      },
      agents: { list: vi.fn(async () => ({ entries: [] })) },
    } as never;
    const bound = await launches.bind({ itemId: t2.itemId, sourceProjectId: INBOX_PROJECT_ID, workspaceId: "wks_bound" }, mockPaseo);
    expect(bound.launchId).toMatch(/^bind-[a-f0-9]{16}$/);
    expect(bound.bound).toBe(true);
    expect((await launches.records({ itemId: t2.itemId })).records.map(r => r.launchId)).toEqual([bound.launchId]);
    expect((await launches.records({ itemId: t2.itemId })).linkedWorkspaceIds).toEqual(["wks_bound", "wks_unified"]);

    const unbound = await launches.unbind(bound.launchId);
    expect(unbound).toEqual({ workspaceId: "wks_bound" });
    expect(await launchStore.read(bound.launchId)).toBeNull();
    expect(await links.list({ relation: "space_task", fromId: "wks_bound", toId: t2.itemId })).toEqual([]);
    expect((await launches.records({ itemId: t2.itemId })).records).toEqual([]);
    expect((await launches.records({ itemId: t2.itemId })).linkedWorkspaceIds).toEqual(["wks_unified"]);

    // Re-unbinding an already-removed bound ID throws cleanly.
    await expect(launches.unbind(bound.launchId)).rejects.toThrow();
  });
});
