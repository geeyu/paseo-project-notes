import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("../server/i18n-server", () => ({ createLocaleService: () => ({ dispose() {}, ready: Promise.resolve() }) }));

import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { PluginRpcContract, PluginSubscriptionContract, RpcOutput } from "@getpaseo/plugin";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import type { input as ZodInput } from "zod";
import contribute from "../index.server";
import { AdminService, getAdminSchemaManifest } from "../server/admin-service";
import { createAdminTools } from "../server/admin-tools";
import { runCli, type CliDeps } from "../server/cli";
import { LinkStore } from "../server/links";
import { SpaceChecklistStore } from "../server/space-checklist";
import { WorkspaceStateBus } from "../server/state-bus";
import { BoardStore, defaultStorageRoot, pluginDataRoot } from "../server/store";
import { writeBoardRpc, INBOX_PROJECT_ID } from "../shared/board";
import { undoTaskTransitionRpc, watchWorkspaceStateSub } from "../shared/reconcile";
import {
  AGENT_META_KEYS,
  WORKSPACE_META_KEYS,
  spaceChecklistMutateRpc,
  spaceChecklistReadRpc,
  spaceInboxRpc,
  spaceSetProjectRpc,
} from "../shared/space-checklist";
import { writeTaxonomyRpc, readTaxonomyRpc } from "../shared/taxonomy";

function makeFakePaseo() {
  const workspaceMeta = new Map<string, Record<string, unknown>>();
  const agentMeta = new Map<string, Record<string, unknown>>();
  const workspaceMetaCalls: Array<{ id: string; patch: Record<string, unknown> }> = [];
  const agentMetaCalls: Array<{ id: string; patch: Record<string, unknown> }> = [];
  const workspacesList: Array<{ id: string; projectId?: string | null; name?: string | null; workspaceDirectory?: string | null; status?: string | null }> = [];

  const applyPatch = (store: Map<string, Record<string, unknown>>, id: string, patch: Record<string, unknown>) => {
    const current = { ...(store.get(id) ?? {}) };
    for (const [key, value] of Object.entries(patch)) {
      if (value === null) delete current[key];
      else current[key] = value;
    }
    store.set(id, current);
  };

  return {
    workspaceMeta,
    agentMeta,
    workspaceMetaCalls,
    agentMetaCalls,
    workspacesList,
    projects: {
      list: vi.fn(async () => ({
        requestId: "r",
        projects: [
          { projectId: "prj_alpha", projectDisplayName: "Alpha Repo", projectRootPath: "/repo/alpha", projectKind: "git" },
          { projectId: "prj_shared", projectDisplayName: "Shared Repo", projectRootPath: "/repo/shared", projectKind: "git" },
        ],
      })),
      subscribe: vi.fn(() => () => undefined),
    },
    providers: {
      snapshot: vi.fn(async () => ({ entries: [] })),
      waitForReady: vi.fn(async () => ({ entries: [] })),
      subscribe: vi.fn(() => () => undefined),
    },
    config: {
      get: vi.fn(async () => ({ requestId: "r", config: { plugins: {}, daemon: { agentProfiles: [] } } })),
    },
    workspaces: {
      list: vi.fn(async () => ({
        requestId: "r",
        entries: workspacesList,
        pageInfo: { nextCursor: null, prevCursor: null, hasMore: false },
      })),
      ref: vi.fn((id: string) => ({
        id,
        current: () => {
          const entry = workspacesList.find(w => w.id === id);
          return entry ? { id, projectId: entry.projectId ?? null, metadata: workspaceMeta.get(id) ?? {} } : null;
        },
        refresh: vi.fn(async () => {
          const entry = workspacesList.find(w => w.id === id);
          return entry ? { id, projectId: entry.projectId ?? null, metadata: workspaceMeta.get(id) ?? {} } : null;
        }),
        setMetadata: vi.fn(async (patch: Record<string, unknown>) => {
          workspaceMetaCalls.push({ id, patch });
          applyPatch(workspaceMeta, id, patch);
        }),
      })),
    },
    agents: {
      list: vi.fn(async () => ({
        requestId: "r",
        entries: [],
        pageInfo: { nextCursor: null, prevCursor: null, hasMore: false },
      })),
      ref: vi.fn((id: string) => ({
        id,
        refresh: vi.fn(async () => null),
        setMetadata: vi.fn(async (patch: Record<string, unknown>) => {
          agentMetaCalls.push({ id, patch });
          applyPatch(agentMeta, id, patch);
        }),
      })),
    },
  };
}

type FakePaseo = ReturnType<typeof makeFakePaseo>;

function mountServerHost(paseo: FakePaseo) {
  const rpcs = new Map<string, { contract: PluginRpcContract; handler: (input: unknown, context: { paseo: unknown }) => unknown }>();
  const subs = new Map<string, { contract: PluginSubscriptionContract; handler: (input: unknown, context: { paseo: unknown; push: (ev: unknown) => void; signal: AbortSignal }) => unknown }>();
  const hooks = new Map<string, Array<(payload: unknown, context: { paseo: unknown; signal: AbortSignal }) => Promise<unknown>>>();

  const server = {
    handle: (contract: PluginRpcContract | PluginSubscriptionContract, handler: never) => {
      if ("event" in contract) subs.set(contract.name, { contract, handler });
      else rpcs.set(contract.name, { contract, handler });
    },
    addHook: (name: string, handler: (payload: unknown, context: { paseo: unknown; signal: AbortSignal }) => Promise<unknown>) => {
      let list = hooks.get(name);
      if (!list) {
        list = [];
        hooks.set(name, list);
      }
      list.push(handler);
      return () => {
        const current = hooks.get(name);
        if (!current) return;
        const idx = current.indexOf(handler);
        if (idx >= 0) current.splice(idx, 1);
      };
    },
    registerSettings: () => ({
      read: async () => ({ status: "ready", values: { language: "zh-CN", archiveOnDone: true, restoreOnReopen: true } }),
      subscribe: () => () => undefined,
    }),
    registerProvider: () => undefined,
  };

  const cleanup = contribute(server as unknown as PluginServerContext);

  const callRpc = async <C extends PluginRpcContract>(contract: C, input: ZodInput<C["input"]>): Promise<RpcOutput<C>> => {
    const entry = rpcs.get(contract.name);
    if (!entry) throw new Error(`RPC not registered: ${contract.name}`);
    const parsedInput = await entry.contract.input.parseAsync(input);
    const out = await entry.handler(parsedInput, { paseo });
    return (await entry.contract.output.parseAsync(out)) as RpcOutput<C>;
  };

  const subscribe = (workspaceId: string) => {
    const entry = subs.get(watchWorkspaceStateSub.name);
    if (!entry) throw new Error("watchWorkspaceStateSub not registered");
    const events: Array<{ version: number; workspaceId: string; reason: string; at: string }> = [];
    const controller = new AbortController();
    const stop = entry.handler({ workspaceId }, {
      paseo,
      push: ev => events.push(ev as { version: number; workspaceId: string; reason: string; at: string }),
      signal: controller.signal,
    });
    return {
      events,
      close: () => {
        controller.abort();
        if (typeof stop === "function") stop();
      },
    };
  };

  const runHook = async (name: string, payload: unknown): Promise<unknown[]> => {
    const handlers = hooks.get(name) ?? [];
    const controller = new AbortController();
    const results: unknown[] = [];
    for (const fn of handlers) {
      results.push(await fn(payload, { paseo, signal: controller.signal }));
    }
    return results;
  };

  return { rpcs, hooks, callRpc, subscribe, runHook, cleanup };
}

async function flushMicrotasks(): Promise<void> {
  await new Promise<void>(resolve => setTimeout(resolve, 15));
}

describe("Zero-Burden Flow: 12 Admin Tools, CLI alignment & Server Lifecycle Hooks", () => {
  let home: string;
  let prevHome: string | undefined;
  let env: Record<string, string | undefined>;
  const cleanups: Array<() => Promise<void> | void> = [];

  beforeEach(async () => {
    prevHome = process.env.PASEO_HOME;
    home = await mkdtemp(path.join(tmpdir(), "project-notes-slice2-"));
    process.env.PASEO_HOME = home;
    env = { ...process.env, PASEO_HOME: home };
    await mkdir(pluginDataRoot(env), { recursive: true });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const fn of cleanups.splice(0).reverse()) {
      await fn();
    }
    if (prevHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = prevHome;
    await rm(home, { recursive: true, force: true });
  });

  it("keeps createAdminTools strictly at 12 tools, drops parentId from pm_task, and supports full checklist operations", async () => {
    const boards = new BoardStore(defaultStorageRoot(env));
    cleanups.push(() => boards.close());
    const links = new LinkStore({ env });
    const stateBus = new WorkspaceStateBus();
    const checklists = new SpaceChecklistStore({ env, boards, links, stateBus });

    const tools = createAdminTools({ boards, links, checklists, stateBus });
    expect(tools).toHaveLength(12);

    const manifest = getAdminSchemaManifest();
    expect(manifest.agentTools).toHaveLength(12);
    const pmTaskSpec = manifest.agentTools.find(tool => tool.name === "pm_task")!;
    expect(pmTaskSpec.summary).not.toContain("parentId");
    expect(JSON.stringify(pmTaskSpec.inputJsonSchema)).not.toContain("parentId");

    const pmTask = tools.find(tool => tool.name === "pm_task")!;
    expect(pmTask.description).not.toContain("parentId");
    expect(pmTask.description).toContain("checklist");

    const paseo = makeFakePaseo();
    const agent = { id: "agent-top", workspaceId: "wks_tools", cwd: home, parentAgentId: null, background: false };
    const exec = async (input: unknown) => {
      const res = await pmTask.execute(input as never, { agent, paseo } as never);
      expect(res.isError).toBeFalsy();
      return res.structuredContent as Record<string, unknown>;
    };

    // 1. list (empty)
    const initial = await exec({ action: "checklist" });
    expect(initial.workspaceId).toBe("wks_tools");
    expect((initial.stats as { open: number }).open).toBe(0);

    // 2. add two items
    const added1 = await exec({ action: "checklist", checklistOp: "add", text: "Fix login edge case" });
    const added2 = await exec({ action: "checklist", checklistOp: "add", text: "Promote to kanban card" });
    const itemsAfterAdd = (added2.file as { items: Array<{ id: string; text: string; done: boolean }> }).items;
    expect(itemsAfterAdd).toHaveLength(2);
    expect((added2.stats as { open: number }).open).toBe(2);

    // 3. toggle first item done
    const firstId = itemsAfterAdd[0]!.id;
    const secondId = itemsAfterAdd[1]!.id;
    const toggled = await exec({ action: "checklist", checklistOp: "toggle", checklistId: firstId, done: true });
    expect((toggled.stats as { open: number; done: number })).toMatchObject({ open: 1, done: 1 });

    // 4. promote_task on second item (resolves pool via space_project link)
    const service = new AdminService({ env, boards, links, checklists, stateBus });
    const pool = (await service.mutateProject({ action: "create", name: "Checkout Pool", color: "blue" })).project!;
    await links.setSpaceProject("wks_tools", pool.id);
    const promoted = await exec({ action: "checklist", checklistOp: "promote_task", checklistId: secondId });
    expect(typeof promoted.promotedTaskId).toBe("string");
    const createdTask = await service.get({ entity: "task", id: promoted.promotedTaskId as string, include: ["links"] }) as Record<string, unknown>;
    expect(createdTask.title).toBe("Promote to kanban card");
    expect(createdTask.poolId).toBe(pool.id);
    expect("parentId" in createdTask).toBe(false);

    // 5. clear_done removes completed items
    const cleared = await exec({ action: "checklist", checklistOp: "clear_done" });
    const remaining = (cleared.file as { items: Array<{ id: string }> }).items;
    expect(remaining.map(item => item.id)).toEqual([secondId]);

    // 6. Legacy parentId passed to pm_task create/update is tolerated without crashing and omitted from query/get
    const legacyCreate = await exec({ action: "create", title: "Flat task", parentId: "00000000-0000-4000-8000-000000000099" });
    const flatTaskId = (legacyCreate.task as { id: string }).id;
    const queried = await service.query({ entity: "tasks" });
    const flatRow = (queried.items as Array<Record<string, unknown>>).find(row => row.id === flatTaskId)!;
    expect("parentId" in flatRow).toBe(false);

    // 7. Workspace metadata synced asynchronously after checklist mutations
    await flushMicrotasks();
    expect(paseo.workspaceMeta.get("wks_tools")?.[WORKSPACE_META_KEYS.CHECKLIST_STATS]).toMatchObject({ open: 1, done: 0 });
  });

  it("returns Space live checklist & summaryDigest in pm_get(entity='space') and supports space_project in pm_link & CLI", async () => {
    const stateBus = new WorkspaceStateBus();
    const service = new AdminService({ env, stateBus });
    cleanups.push(() => service.boards.close());
    const paseo = makeFakePaseo();

    const poolA = (await service.mutateProject({ action: "create", name: "Pool A", color: "green" })).project!;
    const poolB = (await service.mutateProject({ action: "create", name: "Pool B", color: "blue" })).project!;

    const busEvents: Array<{ workspaceId: string; reason: string }> = [];
    const off = stateBus.subscribe("wks_space_1", ev => busEvents.push({ workspaceId: ev.workspaceId, reason: ev.reason }));
    cleanups.push(off);

    // Link space -> poolA
    const linkedA = await service.mutateLink({
      action: "link",
      relation: "space_project",
      fromType: "space",
      fromId: "wks_space_1",
      toType: "project",
      toId: poolA.id,
    }, { paseo: paseo as never });
    expect((linkedA as { created: boolean; edge: { toId: string } })).toMatchObject({
      created: true,
      edge: { relation: "space_project", fromId: "wks_space_1", toId: poolA.id },
    });
    await flushMicrotasks();
    expect(paseo.workspaceMeta.get("wks_space_1")?.[WORKSPACE_META_KEYS.POOL_ID]).toBe(poolA.id);
    expect(busEvents.some(e => e.reason === "link")).toBe(true);

    // Re-linking space -> poolB replaces poolA (single project per Space)
    await service.mutateLink({
      action: "link",
      relation: "space_project",
      fromType: "space",
      fromId: "wks_space_1",
      toType: "project",
      toId: poolB.id,
    }, { paseo: paseo as never });
    const edges = (await service.mutateLink({ action: "list", relation: "space_project", fromId: "wks_space_1" }) as { edges: Array<{ toId: string }> }).edges;
    expect(edges.map(e => e.toId)).toEqual([poolB.id]);

    // Seed live checklist + summaryDigest
    await service.mutateTask({ action: "checklist", workspaceId: "wks_space_1", checklistOp: "add", text: "Check API contract" });
    await service.checklists.upsertFromReconciler({
      workspaceId: "wks_space_1",
      summaryText: "Completed schema alignment and tests",
      headCommit: "abc1234",
    });

    // pm_get without include=['checklist'] returns compact stats & summaryDigest
    const compact = await service.get({ entity: "space", id: "wks_space_1" }) as Record<string, unknown>;
    expect(compact.projectId).toBe(poolB.id);
    expect(compact.checklistStats).toMatchObject({ open: 1, done: 0 });
    expect(compact.summaryDigest).toMatchObject({ text: "Completed schema alignment and tests", headCommit: "abc1234" });
    expect("checklist" in compact).toBe(false);

    // pm_get with include=['checklist'] returns full checklist items + digest
    const full = await service.get({ entity: "space", id: "wks_space_1", include: ["checklist"] }) as {
      checklist: Array<{ text: string }>;
      summaryDigest: { text: string };
    };
    expect(full.checklist.map(item => item.text)).toEqual(["Check API contract"]);
    expect(full.summaryDigest.text).toBe("Completed schema alignment and tests");

    // Unlink space_project clears link and workspace metadata
    const unlinked = await service.mutateLink({
      action: "unlink",
      relation: "space_project",
      fromType: "space",
      fromId: "wks_space_1",
    }, { paseo: paseo as never });
    expect(unlinked).toEqual({ removed: 1 });
    await flushMicrotasks();
    expect(paseo.workspaceMeta.get("wks_space_1")?.[WORKSPACE_META_KEYS.POOL_ID]).toBeUndefined();

    // CLI checklist & link add --relation space_project
    const out: string[] = [];
    const cliDeps: CliDeps = {
      store: service.boards,
      loadProjects: async () => [],
      stdout: s => out.push(s),
      readStdin: async () => "",
      cwd: home,
      env,
    };
    expect(await runCli(["task", "checklist", "add", "CLI checklist item", "--workspace", "wks_cli", "--json"], cliDeps)).toBe(0);
    const cliAdded = JSON.parse(out.join(""));
    expect(cliAdded.stats.open).toBe(1);

    out.length = 0;
    expect(await runCli(["link", "add", "--relation", "space_project", "--from", "wks_cli", "--to", poolA.id, "--json"], cliDeps)).toBe(0);
    expect(await service.links.spaceProjectOf("wks_cli")).toBe(poolA.id);
  });

  it("handles workspace.archive.before warnings, ignores unlocked AI items, and enforces 800ms timeout guardrail", async () => {
    const paseo = makeFakePaseo();
    const { callRpc, runHook, cleanup } = mountServerHost(paseo);
    cleanups.push(cleanup);

    // 1. Only AI-suggested unlocked items -> no archive warning
    const checklists = new SpaceChecklistStore({ env });
    await checklists.upsertFromReconciler({
      workspaceId: "wks_ai_only",
      suggestedTexts: ["AI suggested follow-up"],
    });
    const aiOnlyResults = await runHook("workspace.archive.before", {
      workspace: { id: "wks_ai_only", projectId: null, cwd: home, name: "AI Only", archivedAt: null, untrusted: false, metadata: {} },
    });
    expect(aiOnlyResults).toEqual([undefined]);

    // 2. Locked human unchecked checklist item + open design decision -> structured PluginArchiveWarning[]
    await callRpc(spaceChecklistMutateRpc, {
      workspaceId: "wks_warn",
      op: { type: "add", text: "Do not forget DB migration", source: "user" },
    });
    const admin = new AdminService({ env });
    cleanups.push(() => admin.boards.close());
    const design = await admin.createDesign({
      slug: "warn-design",
      title: "Warn Design",
      archetype: "spec",
      bindCurrentSpace: true,
      artboards: [{ id: "main", title: "Main", width: 1440 }],
    }, { workspaceId: "wks_warn" });
    await admin.mutateDesign({
      op: "add_decision",
      designId: design.designId,
      id: "d-warn01",
      title: "Pick queue engine",
      options: [{ id: "opt-a", label: "SQLite", recommended: true }],
    });

    const warnResults = await runHook("workspace.archive.before", {
      workspace: { id: "wks_warn", projectId: null, cwd: home, name: "Warn Space", archivedAt: null, untrusted: false, metadata: {} },
    });
    const checkResult = warnResults[0] as { warnings: Array<{ code?: string; message: string }> };
    expect(checkResult?.warnings).toHaveLength(2);
    expect(checkResult.warnings[0]).toMatchObject({
      code: "project-notes.open-checklist",
      message: expect.stringContaining("1"),
    });
    expect(checkResult.warnings[1]).toMatchObject({
      code: "project-notes.open-decisions",
      message: expect.stringContaining("1"),
    });

    // 3. Slow checklist store (>800ms) -> times out fast and returns undefined, never blocking archive
    vi.spyOn(SpaceChecklistStore.prototype, "read").mockImplementation(
      () => new Promise(resolve => {
        const timer = setTimeout(() => resolve({ version: 1, revision: 0, workspaceId: "wks_slow", updatedAt: "", archivedAt: null, summaryDigest: null, items: [] }), 4_000);
        (timer as { unref?: () => void }).unref?.();
      }),
    );
    const startedAt = Date.now();
    const timeoutResults = await runHook("workspace.archive.before", {
      workspace: { id: "wks_slow", projectId: null, cwd: home, name: "Slow Space", archivedAt: null, untrusted: false, metadata: {} },
    });
    const elapsedMs = Date.now() - startedAt;
    expect(timeoutResults).toEqual([undefined]);
    expect(elapsedMs).toBeGreaterThanOrEqual(750);
    expect(elapsedMs).toBeLessThan(1_800);
  });

  it("auto-fills workspace project metadata in workspace.create.before and binds space_project in workspace.create.after", async () => {
    const paseo = makeFakePaseo();
    const { callRpc, subscribe, runHook, cleanup } = mountServerHost(paseo);
    cleanups.push(cleanup);

    // Seed pools: Alpha Pool uniquely owns prj_alpha; two pools share prj_shared
    const baseTax = await callRpc(readTaxonomyRpc, {});
    const t1 = await callRpc(writeTaxonomyRpc, { expectedRevision: baseTax.revision, operation: { type: "pool.create", name: "Alpha Pool" } });
    const alphaPoolId = t1.pools.find(p => p.name === "Alpha Pool")!.id;
    const t2 = await callRpc(writeTaxonomyRpc, { expectedRevision: t1.revision, operation: { type: "pool.update", id: alphaPoolId, repoIds: ["prj_alpha", "prj_shared"] } });
    const t3 = await callRpc(writeTaxonomyRpc, { expectedRevision: t2.revision, operation: { type: "pool.create", name: "Beta Pool" } });
    const betaPoolId = t3.pools.find(p => p.name === "Beta Pool")!.id;
    await callRpc(writeTaxonomyRpc, { expectedRevision: t3.revision, operation: { type: "pool.update", id: betaPoolId, repoIds: ["prj_shared"] } });

    // workspace.create.before fills unique poolId
    const [enriched] = await runHook("workspace.create.before", {
      request: { source: { kind: "directory", path: "/repo/alpha", projectId: "prj_alpha" }, metadata: { existing: true } },
    });
    expect(enriched).toMatchObject({
      metadata: { existing: true, [WORKSPACE_META_KEYS.POOL_ID]: alphaPoolId },
    });

    // Ambiguous repo (2 pools) returns undefined
    const [ambiguous] = await runHook("workspace.create.before", {
      request: { source: { kind: "directory", path: "/repo/shared", projectId: "prj_shared" }, metadata: {} },
    });
    expect(ambiguous).toBeUndefined();

    // workspace.create.after creates space_project link, backfills missing metadata, and emits stateBus link event
    const sub = subscribe("wks_created");
    cleanups.push(sub.close);
    await runHook("workspace.create.after", {
      workspace: { id: "wks_created", projectId: "prj_alpha", cwd: "/repo/alpha", name: "Alpha WS", archivedAt: null, untrusted: false, metadata: {} },
    });
    const links = new LinkStore({ env });
    expect(await links.spaceProjectOf("wks_created")).toBe(alphaPoolId);
    expect(paseo.workspaceMeta.get("wks_created")?.[WORKSPACE_META_KEYS.POOL_ID]).toBe(alphaPoolId);
    expect(sub.events.some(e => e.reason === "link")).toBe(true);

    // spaceSetProjectRpc updates binding and emits link
    await callRpc(spaceSetProjectRpc, { workspaceId: "wks_created", poolId: betaPoolId });
    expect(await links.spaceProjectOf("wks_created")).toBe(betaPoolId);
    expect(paseo.workspaceMeta.get("wks_created")?.[WORKSPACE_META_KEYS.POOL_ID]).toBe(betaPoolId);

    // spaceChecklistReadRpc, spaceChecklistMutateRpc(promote_task) & spaceInboxRpc work end-to-end
    const readFile = await callRpc(spaceChecklistReadRpc, { workspaceId: "wks_created" });
    expect(readFile.items).toEqual([]);
    const addedForPromote = await callRpc(spaceChecklistMutateRpc, {
      workspaceId: "wks_created",
      op: { type: "add", text: "Ship release checklist" },
    });
    const addedItemId = (addedForPromote.file.items ?? [])[0]!.id;
    const promotedRpc = await callRpc(spaceChecklistMutateRpc, {
      workspaceId: "wks_created",
      op: { type: "promote_task", id: addedItemId },
    });
    expect(promotedRpc.promotedTaskId).toBeTruthy();
    expect(promotedRpc.promotedProjectId).toBe(INBOX_PROJECT_ID);
    await flushMicrotasks();
    expect(paseo.workspaceMeta.get("wks_created")?.[WORKSPACE_META_KEYS.CHECKLIST_STATS]).toMatchObject({ open: 1, done: 0 });
    const inbox = await callRpc(spaceInboxRpc, { workspaceId: "wks_created" });
    expect(inbox.generatedAt).toBeTruthy();

    // undoTaskTransitionRpc restores previous status and locks `status`
    const createdAutoTask = await callRpc(writeBoardRpc, {
      projectId: INBOX_PROJECT_ID,
      requestId: "undo-auto-seed-1",
      operation: {
        type: "create",
        fields: {
          kind: "task",
          title: "Auto transitioned task",
          body: "",
          status: "doing",
          priority: "normal",
          pinned: false,
          lastActor: "reconciler",
          lastAutoTransition: {
            from: "todo",
            to: "doing",
            at: "2026-12-25T16:00:00.000Z",
            reason: "Workspace code changes",
          },
        },
      },
    });
    const undone = await callRpc(undoTaskTransitionRpc, {
      projectId: INBOX_PROJECT_ID,
      itemId: createdAutoTask.itemId,
    });
    expect(undone).toEqual({ ok: true, restoredStatus: "todo" });
  });

  it("tracks NEEDS_YOU metadata and stateBus attention events across permission.before/after and turn.before", async () => {
    const paseo = makeFakePaseo();
    const { subscribe, runHook, cleanup } = mountServerHost(paseo);
    cleanups.push(cleanup);

    const sub = subscribe("wks_att");
    cleanups.push(sub.close);

    const topAgent = {
      id: "agent-main",
      workspaceId: "wks_att",
      parentAgentId: null,
      provider: "claude",
      cwd: home,
      title: "Main",
      background: false,
      metadata: {},
    };

    // 1. Two concurrent permission requests -> count increments to 2
    await runHook("agent.permission.before", { agent: topAgent, request: { id: "perm-1" } });
    await runHook("agent.permission.before", { agent: topAgent, request: { id: "perm-2" } });
    await flushMicrotasks();
    expect(paseo.agentMeta.get("agent-main")?.[AGENT_META_KEYS.NEEDS_YOU]).toMatchObject({ count: 2, reason: "permission" });
    expect(paseo.workspaceMeta.get("wks_att")?.[WORKSPACE_META_KEYS.NEEDS_YOU]).toMatchObject({ count: 2, reason: "permission" });
    expect(sub.events.filter(e => e.reason === "attention").length).toBeGreaterThanOrEqual(2);

    // 2. Resolving first permission keeps count=1
    await runHook("agent.permission.after", { agent: topAgent, requestId: "perm-1", resolution: { behavior: "allow" } });
    await flushMicrotasks();
    expect(paseo.agentMeta.get("agent-main")?.[AGENT_META_KEYS.NEEDS_YOU]).toMatchObject({ count: 1, reason: "permission" });
    expect(paseo.workspaceMeta.get("wks_att")?.[WORKSPACE_META_KEYS.NEEDS_YOU]).toMatchObject({ count: 1, reason: "permission" });

    // 3. Resolving second permission clears NEEDS_YOU to null (removed from metadata)
    await runHook("agent.permission.after", { agent: topAgent, requestId: "perm-2", resolution: { behavior: "allow" } });
    await flushMicrotasks();
    expect(paseo.agentMeta.get("agent-main")?.[AGENT_META_KEYS.NEEDS_YOU]).toBeUndefined();
    expect(paseo.workspaceMeta.get("wks_att")?.[WORKSPACE_META_KEYS.NEEDS_YOU]).toBeUndefined();

    // 4. Re-mark permission then fire agent.turn.before -> clears NEEDS_YOU and notifies attention
    await runHook("agent.permission.before", { agent: topAgent, request: { id: "perm-3" } });
    await flushMicrotasks();
    expect(paseo.workspaceMeta.get("wks_att")?.[WORKSPACE_META_KEYS.NEEDS_YOU]).toMatchObject({ count: 1, reason: "permission" });

    const beforeCount = sub.events.filter(e => e.reason === "attention").length;
    await runHook("agent.turn.before", { agent: topAgent, turnId: "turn-1" });
    await flushMicrotasks();
    expect(paseo.agentMeta.get("agent-main")?.[AGENT_META_KEYS.NEEDS_YOU]).toBeUndefined();
    expect(paseo.workspaceMeta.get("wks_att")?.[WORKSPACE_META_KEYS.NEEDS_YOU]).toBeUndefined();
    expect(sub.events.filter(e => e.reason === "attention").length).toBeGreaterThan(beforeCount);

    // 5. Subagent turn.before does not emit attention or touch metadata
    const subagent = { ...topAgent, id: "agent-sub", parentAgentId: "agent-main" };
    const beforeSubCount = sub.events.length;
    await runHook("agent.turn.before", { agent: subagent, turnId: "turn-sub" });
    expect(sub.events.length).toBe(beforeSubCount);
  });

  it("injects open checklist items in agent.open.before without calling setMetadata, and injects zero prompt on idle Spaces", async () => {
    const paseo = makeFakePaseo();
    const { callRpc, runHook, cleanup } = mountServerHost(paseo);
    cleanups.push(cleanup);

    const baseOpenRequest = (workspaceId: string) => ({
      agentId: "agent-open",
      workspaceId,
      provider: "claude",
      cwd: home,
      reason: "create" as const,
      purpose: "interactive" as const,
      title: "Session",
      background: false,
      labels: {},
      metadata: {},
      capabilities: { tools: true, disabledTools: [], appendSystemPrompt: true, mcpServers: true },
      tools: [],
      env: {},
      mcpServers: {},
    });

    // 1. Fresh idle Space -> zero system prompt injection and zero setMetadata calls
    const [idleResult] = await runHook("agent.open.before", { request: baseOpenRequest("wks_idle") }) as Array<{
      tools: Array<{ name: string }>;
      appendSystemPrompt?: string[];
    }>;
    expect(idleResult).toBeDefined();
    expect(idleResult!.tools).toHaveLength(12);
    expect(idleResult!.appendSystemPrompt).toBeUndefined();
    expect(paseo.workspaceMetaCalls).toHaveLength(0);
    expect(paseo.agentMetaCalls).toHaveLength(0);

    // 2. Space with 6 open items + 1 done item + 1 AI suggestion -> injects top 5 open non-suggested items
    for (let i = 1; i <= 6; i += 1) {
      await callRpc(spaceChecklistMutateRpc, {
        workspaceId: "wks_active",
        op: { type: "add", text: `Open item ${i}` },
      });
    }
    const doneAdded = await callRpc(spaceChecklistMutateRpc, {
      workspaceId: "wks_active",
      op: { type: "add", text: "Already done item" },
    });
    const doneId = (doneAdded.file.items ?? []).find(item => item.text === "Already done item")!.id;
    await callRpc(spaceChecklistMutateRpc, {
      workspaceId: "wks_active",
      op: { type: "toggle", id: doneId, done: true },
    });
    const checklists = new SpaceChecklistStore({ env });
    await checklists.upsertFromReconciler({
      workspaceId: "wks_active",
      suggestedTexts: ["Hidden suggestion"],
    });

    // Reset metadata call counters before testing agent.open.before
    paseo.workspaceMetaCalls.length = 0;
    paseo.agentMetaCalls.length = 0;

    const [activeResult] = await runHook("agent.open.before", { request: baseOpenRequest("wks_active") }) as Array<{
      appendSystemPrompt?: string[];
    }>;
    expect(activeResult).toBeDefined();
    expect(activeResult!.appendSystemPrompt).toHaveLength(1);
    const block = activeResult!.appendSystemPrompt![0]!;
    expect(block).toContain("[Project Notes · Active Space State]");
    expect(block).toContain("- Checklist (open=6): Open item 1; Open item 2; Open item 3; Open item 4; Open item 5");
    expect(block).not.toContain("Open item 6");
    expect(block).not.toContain("Already done item");
    expect(block).not.toContain("Hidden suggestion");
    expect(paseo.workspaceMetaCalls).toHaveLength(0);
    expect(paseo.agentMetaCalls).toHaveLength(0);
  });
});
