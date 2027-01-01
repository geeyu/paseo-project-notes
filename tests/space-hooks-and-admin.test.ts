import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("../server/i18n-server", () => ({ createLocaleService: () => ({ dispose() {}, ready: Promise.resolve() }) }));

import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { PluginRpcContract, PluginSubscriptionContract, RpcOutput } from "@getpaseo/plugin";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import type { input as ZodInput } from "zod";
import contribute from "../index.server";
import { AdminService, getAdminSchemaManifest } from "../server/admin-service";
import { createAdminTools } from "../server/admin-tools";
import { runCli, type CliDeps } from "../server/cli";
import { DesignStatusService } from "../server/design-status";
import { LinkStore } from "../server/links";
import { WorkspaceStateBus } from "../server/state-bus";
import { BoardStore, defaultStorageRoot, pluginDataRoot } from "../server/store";
import { writeBoardRpc, readTaskContextRpc, INBOX_PROJECT_ID } from "../shared/board";
import { promptsReadRpc, promptsWriteRpc } from "../shared/prompts";
import { undoTaskTransitionRpc, watchWorkspaceStateSub } from "../shared/reconcile";
import {
  AGENT_META_KEYS,
  WORKSPACE_META_KEYS,
  spaceInboxRpc,
  spaceResolveProjectActionRpc,
  spaceSetProjectRpc,
} from "../shared/space-checklist";
import { writeTaxonomyRpc, readTaxonomyRpc } from "../shared/taxonomy";

function makeFakePaseo() {
  const workspaceMeta = new Map<string, Record<string, unknown>>();
  const agentMeta = new Map<string, Record<string, unknown>>();
  const workspaceMetaCalls: Array<{ id: string; patch: Record<string, unknown> }> = [];
  const agentMetaCalls: Array<{ id: string; patch: Record<string, unknown> }> = [];
  const workspacesList: Array<{ id: string; projectId?: string | null; name?: string | null; title?: string | null; workspaceDirectory?: string | null; status?: string | null }> = [];
  let setMetadataHook: ((id: string, patch: Record<string, unknown>) => Promise<void> | void) | null = null;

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
    setWorkspaceMetadataHook(fn: ((id: string, patch: Record<string, unknown>) => Promise<void> | void) | null) {
      setMetadataHook = fn;
    },
    projects: {
      list: vi.fn(async () => ({
        requestId: "r",
        projects: [
          { projectId: "prj_alpha", projectDisplayName: "Alpha Repo", projectRootPath: "/repo/alpha", projectKind: "git" },
          { projectId: "prj_shared", projectDisplayName: "Shared Repo", projectRootPath: "/repo/shared", projectKind: "git" },
          { projectId: "prj_fresh", projectDisplayName: "Nova Billing", projectRootPath: "/repo/nova-billing", projectKind: "git" },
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
          if (setMetadataHook) await setMetadataHook(id, patch);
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
  await new Promise<void>(resolve => setTimeout(resolve, 25));
}

describe("Notion × Paseo: 12 Admin Tools, CLI alignment & Server Lifecycle Hooks", () => {
  let home: string;
  let prevHome: string | undefined;
  let env: Record<string, string | undefined>;
  const cleanups: Array<() => Promise<void> | void> = [];

  beforeEach(async () => {
    prevHome = process.env.PASEO_HOME;
    home = await mkdtemp(path.join(tmpdir(), "project-notes-hooks-"));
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

  it("keeps createAdminTools strictly at 12 tools, exposes parentId/autoSummary/reparent on pm_task (no checklist), and syncs TASK_STATS", async () => {
    const boards = new BoardStore(defaultStorageRoot(env));
    cleanups.push(() => boards.close());
    const links = new LinkStore({ env });
    const stateBus = new WorkspaceStateBus();

    const tools = createAdminTools({ boards, links, stateBus });
    expect(tools).toHaveLength(12);

    const manifest = getAdminSchemaManifest();
    expect(manifest.agentTools).toHaveLength(12);
    const pmTaskSpec = manifest.agentTools.find(tool => tool.name === "pm_task")!;
    const pmTaskSchemaJson = JSON.stringify(pmTaskSpec.inputJsonSchema);
    expect(pmTaskSchemaJson).toContain("parentId");
    expect(pmTaskSchemaJson).toContain("autoSummary");
    expect(pmTaskSchemaJson).toContain('"const":"reparent"');
    expect(pmTaskSchemaJson).not.toContain('"const":"checklist"');

    const pmTask = tools.find(tool => tool.name === "pm_task")!;
    expect(pmTask.description).toContain("parentId");
    expect(pmTask.description).toContain("autoSummary");
    expect(pmTask.description).toContain("reparent");
    expect(pmTask.description.toLowerCase()).not.toContain("checklist");

    const service = new AdminService({ env, boards, links, stateBus });
    const pool = (await service.mutateProject({ action: "create", name: "Checkout Pool", color: "blue" })).project!;
    await links.setSpaceProject("wks_tools", pool.id);

    const paseo = makeFakePaseo();
    const agent = { id: "agent-top", workspaceId: "wks_tools", cwd: home, parentAgentId: null, background: false };
    const exec = async (input: unknown) => {
      const res = await pmTask.execute(input as never, { agent, paseo } as never);
      expect(res.isError).toBeFalsy();
      return res.structuredContent as Record<string, unknown>;
    };

    // 1. Create root task -> auto-inherits Space's project poolId and binds Space.
    const rootRes = await exec({
      action: "create",
      title: "Ship Checkout V2",
      status: "doing",
      autoSummary: "API contract ready",
      bindCurrentSpace: true,
    });
    const rootId = (rootRes.task as { id: string }).id;
    expect(rootRes.task).toMatchObject({ poolId: pool.id, parentId: null, autoSummary: "API contract ready" });

    // 2. Create child subtask with parentId -> inherits poolId and records parentId.
    const childRes = await exec({
      action: "create",
      title: "Add idempotency key",
      parentId: rootId,
      status: "todo",
      bindCurrentSpace: true,
    });
    const childId = (childRes.task as { id: string }).id;
    expect(childRes.task).toMatchObject({ parentId: rootId, poolId: pool.id });

    // 3. Create sibling and reparent via demote -> promote -> cycle guard.
    const sibRes = await exec({ action: "create", title: "Write checkout tests", status: "todo", bindCurrentSpace: true });
    const sibId = (sibRes.task as { id: string }).id;
    const demoted = await exec({ action: "reparent", id: sibId, mode: "demote", targetSiblingId: childId });
    expect(demoted).toMatchObject({ changed: true, parentId: childId });

    // Cycle attempt returns tool error cleanly.
    const cycleAttempt = await pmTask.execute(
      { action: "reparent", id: rootId, mode: "set_parent", parentId: sibId } as never,
      { agent, paseo } as never,
    );
    expect(cycleAttempt.isError).toBe(true);

    const promoted = await exec({ action: "reparent", id: sibId, mode: "promote" });
    expect(promoted).toMatchObject({ changed: true, parentId: rootId });

    // 4. Transition child to done with atomic autoSummary & snapshot.
    const doneRes = await exec({
      action: "transition",
      id: childId,
      status: "done",
      autoSummary: "Idempotency verified via 12 unit tests",
      snapshot: {
        updatedAt: "2026-12-25T15:00:00.000Z",
        completed: ["Added idempotency middleware"],
        verified: "vitest 12/12 green",
        source: "agent",
      },
    });
    expect(doneRes.task).toMatchObject({
      status: "done",
      autoSummary: "Idempotency verified via 12 unit tests",
    });

    // 5. pm_query surfaces parentId & autoSummary cleanly.
    const queried = await service.query({ entity: "tasks", includeDone: true });
    const childRow = (queried.items as Array<Record<string, unknown>>).find(row => row.id === childId)!;
    expect(childRow.parentId).toBe(rootId);
    expect(childRow.autoSummary).toBe("Idempotency verified via 12 unit tests");

    // 6. Workspace metadata TASK_STATS synced asynchronously.
    await flushMicrotasks();
    expect(paseo.workspaceMeta.get("wks_tools")?.[WORKSPACE_META_KEYS.TASK_STATS]).toMatchObject({
      active: 2,
      doing: 1,
      done: 1,
    });
  });

  it("returns Space task tree, linked designs, and project in pm_get(entity='space') and supports space_project & reparent via pm_link & CLI", async () => {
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

    // Seed a 2-level task tree + design inside wks_space_1
    const spaceDesign = await service.createDesign({
      slug: "space-arch",
      title: "Space Architecture",
      archetype: "diagram",
      projectId: poolB.id,
      bindCurrentSpace: true,
      artboards: [{ id: "overview", title: "Overview", width: 1440 }],
    }, { workspaceId: "wks_space_1" });
    const rootTask = await service.mutateTask({
      action: "create",
      title: "Parent Feature",
      status: "doing",
      autoSummary: "Core path implemented",
      bindCurrentSpace: true,
    }, { workspaceId: "wks_space_1" });
    const childTask = await service.mutateTask({
      action: "create",
      title: "Child Verification",
      parentId: rootTask.task!.id,
      status: "done",
      bindCurrentSpace: true,
    }, { workspaceId: "wks_space_1" });

    // pm_get(entity="space") returns project, flattened task tree with depth & rollup, and linked designs
    const spaceView = await service.get({ entity: "space", id: "wks_space_1", include: ["links"] }) as {
      workspaceId: string;
      projectId: string | null;
      projectName: string | null;
      tasks: Array<{ id: string; parentId: string | null; depth: number; rollup: { totalDescendants: number; doneDescendants: number; progressPct: number }; designIds: string[] }>;
      designs: Array<{ designId: string; slug: string; taskIds: string[] }>;
      links: unknown[];
    };
    expect(spaceView.projectId).toBe(poolB.id);
    expect(spaceView.projectName).toBe("Pool B");
    expect(spaceView.tasks).toHaveLength(2);
    expect(spaceView.tasks[0]).toMatchObject({
      id: rootTask.task!.id,
      parentId: null,
      depth: 0,
      rollup: { totalDescendants: 1, doneDescendants: 1, progressPct: 100 },
      designIds: [spaceDesign.designId],
    });
    expect(spaceView.tasks[1]).toMatchObject({
      id: childTask.task!.id,
      parentId: rootTask.task!.id,
      depth: 1,
    });
    expect(spaceView.designs).toEqual([
      expect.objectContaining({
        designId: spaceDesign.designId,
        slug: "space-arch",
        taskIds: [rootTask.task!.id],
      }),
    ]);
    expect(spaceView.links.length).toBeGreaterThan(0);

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

    // CLI task create --parent, task reparent --promote, and link add --relation space_project
    const out: string[] = [];
    const cliDeps: CliDeps = {
      store: service.boards,
      loadProjects: async () => [],
      stdout: s => out.push(s),
      readStdin: async () => "",
      cwd: home,
      env,
    };
    expect(await runCli(["task", "create", "--title", "CLI Root", "--no-bind-space", "--json"], cliDeps)).toBe(0);
    const cliRoot = JSON.parse(out.join("")).task as { id: string };

    out.length = 0;
    expect(await runCli(["task", "create", "--title", "CLI Subtask", "--parent", cliRoot.id, "--no-bind-space", "--json"], cliDeps)).toBe(0);
    const cliSub = JSON.parse(out.join("")).task as { id: string; parentId: string | null };
    expect(cliSub.parentId).toBe(cliRoot.id);

    out.length = 0;
    expect(await runCli(["task", "reparent", cliSub.id, "--promote", "--json"], cliDeps)).toBe(0);
    expect(JSON.parse(out.join("")).parentId).toBeNull();

    out.length = 0;
    expect(await runCli(["link", "add", "--relation", "space_project", "--from", "wks_cli", "--to", poolA.id, "--json"], cliDeps)).toBe(0);
    expect(await service.links.spaceProjectOf("wks_cli")).toBe(poolA.id);
  });

  it("checks open design decisions in workspace.archive.before and enforces 800ms timeout guardrail", async () => {
    const paseo = makeFakePaseo();
    const { runHook, cleanup } = mountServerHost(paseo);
    cleanups.push(cleanup);

    // 1. Space with no open design decisions -> returns undefined (never blocks archive).
    const cleanResults = await runHook("workspace.archive.before", {
      workspace: { id: "wks_clean", projectId: null, cwd: home, name: "Clean Space", archivedAt: null, untrusted: false, metadata: {} },
    });
    expect(cleanResults).toEqual([undefined]);

    // 2. Space with an open design decision -> returns structured `project-notes.open-decisions` warning.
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
    expect(checkResult?.warnings).toHaveLength(1);
    expect(checkResult.warnings[0]).toMatchObject({
      code: "project-notes.open-decisions",
      message: expect.stringContaining("1"),
    });

    // 3. Slow DesignStatusService (>800ms) -> times out at ~800ms and returns undefined, never blocking archive.
    vi.spyOn(DesignStatusService.prototype, "statusForWorkspace").mockImplementation(
      () => new Promise(resolve => {
        const timer = setTimeout(() => resolve({ design: null, count: 0, totalOpenDecisions: 0 }), 4_000);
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

  it("auto-matches or auto-creates project pools in workspace.create.before/after, binds space_project + metadata[POOL_ID], and serves new RPCs", async () => {
    const paseo = makeFakePaseo();
    const { callRpc, subscribe, runHook, cleanup } = mountServerHost(paseo);
    cleanups.push(cleanup);

    // Seed pools: Alpha Pool uniquely owns prj_alpha; two pools share prj_shared.
    const baseTax = await callRpc(readTaxonomyRpc, {});
    const t1 = await callRpc(writeTaxonomyRpc, { expectedRevision: baseTax.revision, operation: { type: "pool.create", name: "Alpha Pool" } });
    const alphaPoolId = t1.pools.find(p => p.name === "Alpha Pool")!.id;
    const t2 = await callRpc(writeTaxonomyRpc, { expectedRevision: t1.revision, operation: { type: "pool.update", id: alphaPoolId, repoIds: ["prj_alpha", "prj_shared"] } });
    const t3 = await callRpc(writeTaxonomyRpc, { expectedRevision: t2.revision, operation: { type: "pool.create", name: "Beta Pool" } });
    const betaPoolId = t3.pools.find(p => p.name === "Beta Pool")!.id;
    await callRpc(writeTaxonomyRpc, { expectedRevision: t3.revision, operation: { type: "pool.update", id: betaPoolId, repoIds: ["prj_shared"] } });

    // workspace.create.before fills unique poolId.
    const [enriched] = await runHook("workspace.create.before", {
      request: { source: { kind: "directory", path: "/repo/alpha", projectId: "prj_alpha" }, metadata: { existing: true } },
    });
    expect(enriched).toMatchObject({
      metadata: { existing: true, [WORKSPACE_META_KEYS.POOL_ID]: alphaPoolId },
    });

    // Ambiguous repo (2 pools) returns undefined.
    const [ambiguous] = await runHook("workspace.create.before", {
      request: { source: { kind: "directory", path: "/repo/shared", projectId: "prj_shared" }, metadata: {} },
    });
    expect(ambiguous).toBeUndefined();

    // workspace.create.after binds matched pool, syncs metadata[POOL_ID], and emits stateBus link event.
    const sub = subscribe("wks_created");
    cleanups.push(sub.close);
    await runHook("workspace.create.after", {
      workspace: { id: "wks_created", projectId: "prj_alpha", cwd: "/repo/alpha", name: "Alpha WS", archivedAt: null, untrusted: false, metadata: {} },
    });
    const links = new LinkStore({ env });
    expect(await links.spaceProjectOf("wks_created")).toBe(alphaPoolId);
    expect(paseo.workspaceMeta.get("wks_created")?.[WORKSPACE_META_KEYS.POOL_ID]).toBe(alphaPoolId);
    expect(sub.events.some(e => e.reason === "link")).toBe(true);

    // workspace.create.after for a brand-new repo (`prj_fresh`) with no existing pool leaves Space unassigned (AC-D3: never auto-creates pools!).
    await runHook("workspace.create.after", {
      workspace: { id: "wks_brand_new", projectId: "prj_fresh", cwd: "/repo/nova-billing", name: "New Chat", archivedAt: null, untrusted: false, metadata: {} },
    });
    const taxAfterAuto = await callRpc(readTaxonomyRpc, {});
    expect(taxAfterAuto.pools.find(p => p.name === "Nova Billing")).toBeUndefined();
    expect(await links.spaceProjectOf("wks_brand_new")).toBeNull();
    expect(paseo.workspaceMeta.get("wks_brand_new")?.[WORKSPACE_META_KEYS.POOL_ID]).toBeUndefined();

    // spaceSetProjectRpc updates binding and emits link.
    await callRpc(spaceSetProjectRpc, { workspaceId: "wks_created", poolId: betaPoolId });
    expect(await links.spaceProjectOf("wks_created")).toBe(betaPoolId);
    expect(paseo.workspaceMeta.get("wks_created")?.[WORKSPACE_META_KEYS.POOL_ID]).toBe(betaPoolId);

    // spaceResolveProjectActionRpc switches & undoes cleanly.
    const switched = await callRpc(spaceResolveProjectActionRpc, {
      workspaceId: "wks_created",
      operation: "switch",
      targetPoolId: alphaPoolId,
    });
    expect(switched).toMatchObject({ ok: true, poolId: alphaPoolId, poolName: "Alpha Pool" });
    expect(await links.spaceProjectOf("wks_created")).toBe(alphaPoolId);

    // promptsWriteRpc & promptsReadRpc persist decoupled prompts.
    const writtenPrompt = await callRpc(promptsWriteRpc, {
      requestId: "rpc-prompt-create-1",
      operation: { type: "create", fields: { title: "Ship Check", body: "Run tests on {{branch}}", tags: ["release"], pinned: true } },
    });
    expect(writtenPrompt.replayed).toBe(false);
    const readPrompts = await callRpc(promptsReadRpc, {});
    expect(readPrompts.prompts.map(p => p.id)).toEqual([writtenPrompt.promptId]);

    // spaceInboxRpc works end-to-end.
    const inbox = await callRpc(spaceInboxRpc, { workspaceId: "wks_created" });
    expect(inbox.generatedAt).toBeTruthy();

    // undoTaskTransitionRpc restores previous status and locks `status`.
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
          autoSummary: "已完成核心链路验证",
          lastActor: "reconciler",
          lastAutoTransition: {
            from: "todo",
            to: "doing",
            at: "2026-12-25T16:00:00.000Z",
            reason: "Workspace code changes",
          },
        },
        organize: { title: true, workType: true, priority: true, pool: true },
      },
    });
    const taskCtx = await callRpc(readTaskContextRpc, { itemId: createdAutoTask.itemId });
    expect(taskCtx.summaries).toEqual([
      expect.objectContaining({
        taskId: createdAutoTask.itemId,
        summary: "已完成核心链路验证",
      }),
    ]);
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

  it("injects 5-point self-tracking protocol + live Space context in agent.open.before for all top-level agents (including idle Spaces) without blocking on setMetadata or injecting checklist", async () => {
    const paseo = makeFakePaseo();
    const { callRpc, runHook, cleanup } = mountServerHost(paseo);
    cleanups.push(cleanup);

    const baseOpenRequest = (workspaceId: string, overrides: Record<string, unknown> = {}) => ({
      agentId: "agent-open",
      workspaceId,
      provider: "claude",
      cwd: home,
      reason: "create" as const,
      purpose: "interactive" as const,
      title: "New Chat",
      background: false,
      labels: {},
      metadata: {},
      capabilities: { tools: true, disabledTools: [], appendSystemPrompt: true, mcpServers: true },
      tools: [],
      env: {},
      mcpServers: {},
      ...overrides,
    });

    // 1. Fresh idle Space -> STILL injects 12 tools + 5-point self-tracking protocol, never blocks on setMetadata, zero checklist noise.
    let releaseSlowMeta!: () => void;
    const slowMetaGate = new Promise<void>(resolve => { releaseSlowMeta = resolve; });
    paseo.setWorkspaceMetadataHook(() => slowMetaGate);
    try {
      const started = Date.now();
      const [idleResult] = await runHook("agent.open.before", {
        request: baseOpenRequest("wks_idle", { title: "Payments Refactor" }),
      }) as Array<{
        tools: Array<{ name: string }>;
        appendSystemPrompt?: string[];
      }>;
      const elapsed = Date.now() - started;
      // Must return immediately without awaiting background setMetadata!
      expect(elapsed).toBeLessThan(500);
      expect(idleResult).toBeDefined();
      expect(idleResult!.tools).toHaveLength(12);
      expect(idleResult!.appendSystemPrompt).toHaveLength(1);
      const idleBlock = idleResult!.appendSystemPrompt![0]!;
      expect(idleBlock).toContain("[Project Notes · Live Space Context & Self-Tracking Protocol]");
      expect(idleBlock).toContain("Space: workspaceId=wks_idle");
      expect(idleBlock).toContain("Tasks: (none yet)");
      expect(idleBlock).toContain("1. Before starting substantive work");
      expect(idleBlock).toContain("parentId=<current-task-id>");
      expect(idleBlock).toContain("2. Only on substantive progress or completion");
      expect(idleBlock).toContain("NEVER fill `snapshot.authorityRefs`");
      expect(idleBlock).toContain("3. Calling design_create");
      expect(idleBlock).toContain("4. Never fabricate verification results");
      expect(idleBlock.toLowerCase()).not.toContain("checklist");
    } finally {
      paseo.setWorkspaceMetadataHook(null);
      releaseSlowMeta();
    }

    // 2. Active Space with bound project, 2-level task tree, and open design -> injects real live Space context with 0 setMetadata calls.
    const baseTax = await callRpc(readTaxonomyRpc, {});
    const taxWithPool = await callRpc(writeTaxonomyRpc, { expectedRevision: baseTax.revision, operation: { type: "pool.create", name: "Studio Engine" } });
    const poolId = taxWithPool.pools.find(p => p.name === "Studio Engine")!.id;
    await callRpc(spaceSetProjectRpc, { workspaceId: "wks_active", poolId });

    const admin = new AdminService({ env });
    cleanups.push(() => admin.boards.close());
    const parentTask = await admin.mutateTask({
      action: "create",
      title: "Implement hierarchical sidebar",
      status: "doing",
      autoSummary: "Tree builder ready",
      bindCurrentSpace: true,
    }, { workspaceId: "wks_active" });
    const childTask = await admin.mutateTask({
      action: "create",
      title: "Add keyboard indent shortcuts",
      parentId: parentTask.task!.id,
      status: "todo",
      bindCurrentSpace: true,
    }, { workspaceId: "wks_active" });
    const design = await admin.createDesign({
      slug: "sidebar-tree",
      title: "Sidebar Tree Spec",
      archetype: "ui",
      bindCurrentSpace: true,
      artboards: [{ id: "main", title: "Main", width: 1440 }],
    }, { workspaceId: "wks_active" });
    await admin.mutateDesign({
      op: "add_decision",
      designId: design.designId,
      id: "d-tree01",
      title: "Default expand depth",
      options: [{ id: "d2", label: "2 levels", recommended: true }],
    });

    paseo.workspaceMetaCalls.length = 0;
    paseo.agentMetaCalls.length = 0;

    const [activeResult] = await runHook("agent.open.before", { request: baseOpenRequest("wks_active") }) as Array<{
      tools: Array<{ name: string }>;
      appendSystemPrompt?: string[];
    }>;
    expect(activeResult).toBeDefined();
    expect(activeResult!.tools).toHaveLength(12);
    expect(activeResult!.appendSystemPrompt).toHaveLength(1);
    const activeBlock = activeResult!.appendSystemPrompt![0]!;
    expect(activeBlock).toContain(`project=Studio Engine (${poolId})`);
    expect(activeBlock).toContain(`- [doing] Implement hierarchical sidebar (id=${parentTask.task!.id}) — Tree builder ready`);
    expect(activeBlock).toContain(`  - [todo] Add keyboard indent shortcuts (id=${childTask.task!.id})`);
    expect(activeBlock).toContain(`${design.designId} "Sidebar Tree Spec" state=drafting openDecisions=1`);
    expect(activeBlock.toLowerCase()).not.toContain("checklist");
    expect(paseo.workspaceMetaCalls).toHaveLength(0);
    expect(paseo.agentMetaCalls).toHaveLength(0);

    // 3. Subagent receives strictly 3 read-only tools and zero protocol prompt injection.
    const [subResult] = await runHook("agent.open.before", {
      request: baseOpenRequest("wks_active", { labels: { "paseo.parent-agent-id": "agent-parent" } }),
    }) as Array<{
      tools: Array<{ name: string }>;
      appendSystemPrompt?: string[];
    }>;
    expect(subResult!.tools.map(t => t.name).sort()).toEqual(["pm_get", "pm_overview", "pm_query"]);
    expect(subResult!.appendSystemPrompt).toBeUndefined();
  });

  it("shields all 7 lifecycle hooks from throwing, keeps turn.before & permission.before non-blocking, caps agent.open.before prompt budget, and rolls back createDesign disk dir on SQLite failure", async () => {
    const paseo = makeFakePaseo();
    const { runHook, cleanup } = mountServerHost(paseo);
    cleanups.push(cleanup);

    // 1. All 7 hooks swallow malformed payload / host errors cleanly without throwing to the Paseo host.
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      await expect(runHook("agent.turn.before", { agent: null })).resolves.toBeDefined();
      await expect(runHook("agent.close.after", { agent: null })).resolves.toBeDefined();
      await expect(runHook("agent.archive.after", { agent: null })).resolves.toBeDefined();
      await expect(runHook("agent.permission.before", { agent: null, request: null })).resolves.toBeDefined();
      await expect(runHook("agent.permission.after", { agent: null, requestId: null })).resolves.toBeDefined();
      await expect(runHook("agent.turn.after", { agent: null, outcome: null })).resolves.toBeDefined();
      await expect(runHook("workspace.archive.after", { workspace: null })).resolves.toBeDefined();
    } finally {
      errSpy.mockRestore();
    }

    // 2. agent.permission.before and agent.turn.before return immediately without awaiting slow host metadata RPCs.
    let releaseSlow!: () => void;
    const slowGate = new Promise<void>(resolve => { releaseSlow = resolve; });
    paseo.setWorkspaceMetadataHook(() => slowGate);
    const agent = {
      id: "agent-nonblock",
      workspaceId: "wks_nonblock",
      parentAgentId: null,
      provider: "claude",
      cwd: home,
      title: "Nonblock",
      background: false,
      metadata: {},
    };
    try {
      const t0 = Date.now();
      await runHook("agent.permission.before", { agent, request: { id: "perm-nb" } });
      await runHook("agent.turn.before", { agent, turnId: "turn-nb" });
      expect(Date.now() - t0).toBeLessThan(300);
    } finally {
      paseo.setWorkspaceMetadataHook(null);
      releaseSlow();
      await flushMicrotasks();
    }

    // 3. agent.open.before enforces hard prompt budget: <=12 doing+ancestor tasks, <=80 char titles, <=3500 total chars with (+N more).
    const admin = new AdminService({ env });
    cleanups.push(() => admin.boards.close());
    const longTitlePrefix = "A".repeat(110);
    const longSummary = "正在持续验证高并发长链路压测数据与边界异常处理并补充完整回归测试证据".repeat(4);
    for (let i = 0; i < 16; i += 1) {
      await admin.mutateTask(
        {
          action: "create",
          title: `${longTitlePrefix}-${i}`,
          status: "doing",
          autoSummary: `${longSummary}-${i}`,
          bindCurrentSpace: true,
        },
        { workspaceId: "wks_budget" },
      );
    }
    const [budgetResult] = await runHook("agent.open.before", {
      request: {
        agentId: "agent-budget",
        workspaceId: "wks_budget",
        provider: "claude",
        cwd: home,
        reason: "create",
        purpose: "interactive",
        title: "Budget Test",
        background: false,
        labels: {},
        metadata: {},
        capabilities: { tools: true, disabledTools: [], appendSystemPrompt: true, mcpServers: true },
        tools: [],
        env: {},
        mcpServers: {},
      },
    }) as Array<{ appendSystemPrompt?: string[] }>;
    const promptBlock = budgetResult?.appendSystemPrompt?.[0] ?? "";
    expect(promptBlock.length).toBeLessThanOrEqual(3_500);
    expect(promptBlock).toMatch(/\(\+\d+ more tasks/);
    const renderedTaskLines = promptBlock.split("\n").filter(line => /^\s*- \[doing\]/.test(line));
    expect(renderedTaskLines.length).toBeLessThanOrEqual(12);
    expect(renderedTaskLines.length).toBeGreaterThan(0);
    for (const line of renderedTaskLines) {
      expect(line).not.toContain(longTitlePrefix);
      expect(line).toContain("…");
    }

    // 4. createDesign rolls back its newly created disk directory if the subsequent SQLite link transaction fails.
    const designsDir = path.join(pluginDataRoot(env), "designs");
    const keysBefore = new Set(await readdir(designsDir).catch(() => []));
    const failingLinks = Object.create(admin.links) as typeof admin.links;
    failingLinks.linkInTx = () => {
      throw new Error("simulated sqlite tx failure");
    };
    const failingAdmin = new AdminService({ env, boards: admin.boards, taxonomy: admin.taxonomy, links: failingLinks });
    await expect(
      failingAdmin.createDesign(
        {
          slug: "rollback-slug",
          title: "Rollback Test",
          archetype: "ui",
          artboards: [{ id: "main", title: "Main", width: 1440 }],
          workspaceId: "wks_rollback",
          bindCurrentSpace: true,
        },
        { workspaceId: "wks_rollback" },
      ),
    ).rejects.toThrow("simulated sqlite tx failure");
    const keysAfter = await readdir(designsDir).catch(() => []);
    for (const key of keysAfter) {
      if (keysBefore.has(key)) continue;
      const children = await readdir(path.join(designsDir, key)).catch(() => []);
      expect(children).not.toContain("rollback-slug");
    }
  });
});
