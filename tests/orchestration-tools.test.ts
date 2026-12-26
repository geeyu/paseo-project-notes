import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("../server/i18n-server", () => ({ createLocaleService: () => ({ dispose() {}, ready: Promise.resolve() }) }));

import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { AgentToolDefinition, PluginServerContext } from "@getpaseo/plugin/server";
import contribute from "../index.server";
import {
  buildManagedDispatchLabels,
  createOrchestrationTools,
  isAuthorizedOrchestrator,
  LABEL_DISPATCH_DEPTH,
  LABEL_EXPECTS_CODE_CHANGE,
  LABEL_IM_CONNECTION,
  LABEL_MANAGED_BY,
  LABEL_NOTIFY_OWNER,
  LABEL_ORCHESTRATOR_BOT_ID,
  LABEL_PASEO_ROLE,
  LABEL_TASK_REF,
  LABEL_WAKE_OWNER,
  ORCHESTRATION_TOOL_NAMES,
  pmDispatchInputSchema,
} from "../server/orchestration-tools";
import { pluginDataRoot } from "../server/store";

const execFileAsync = promisify(execFile);

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test Bot",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test Bot",
      GIT_COMMITTER_EMAIL: "test@example.com",
      GIT_TERMINAL_PROMPT: "0",
    },
  });
  return stdout.trim();
}

function makeOrchestrationPaseo(repoDir: string) {
  const createdAgents: Array<{
    id: string;
    workspaceId: string;
    config: Record<string, unknown>;
    labels: Record<string, string>;
    title: string;
    prompt: string;
  }> = [];
  const workspaceMeta = new Map<string, Record<string, unknown>>();
  const archiveCalls: Array<{ workspaceId: string; args: unknown[] }> = [];
  const sendCalls: Array<{ agentId: string; text: string; opts: unknown }> = [];
  const liveAgents = new Map<string, {
    id: string;
    workspaceId: string;
    status: string;
    title: string;
    provider: string;
    archivedAt: string | null;
    createdAt: string;
    updatedAt: string;
    labels: Record<string, string>;
    pendingPermissions?: Array<{ id: string }>;
    metadata?: Record<string, unknown>;
  }>();
  const workspaceStore = new Map<string, {
    id: string;
    projectId: string | null;
    workspaceDirectory: string;
    metadata: Record<string, unknown>;
  }>();
  let antigravityReady = true;
  let includeAntigravityProfile = true;
  let sendShouldFailOnce = false;
  let agentCounter = 0;
  let wsCounter = 0;
  const createdWorkspaceRequests: Array<{ id: string; metadata?: Record<string, unknown> }> = [];

  const getProfiles = () => [
    { id: "omp-default", name: "OMP Default", provider: "omp", model: "deepseek-v4", modeId: "full", thinkingOptionId: "max" },
    ...(includeAntigravityProfile
      ? [{ id: "gemini-pro", name: "Gemini Pro", provider: "antigravity", model: "gemini-4-neon", modeId: "default", thinkingOptionId: "high" }]
      : []),
  ];

  const buildCatalog = () => ({
    entries: [
      {
        provider: "omp",
        label: "OMP",
        status: "ready",
        models: [{ id: "deepseek-v4", label: "DeepSeek", isDefault: true, thinkingOptions: [{ id: "max", label: "Max" }], defaultThinkingOptionId: "max" }],
        modes: [{ id: "full", label: "Full" }],
        defaultModeId: "full",
      },
      {
        provider: "antigravity",
        label: "Antigravity",
        status: antigravityReady ? "ready" : "error",
        models: antigravityReady
          ? [{ id: "gemini-4-neon", label: "Gemini Neon", isDefault: true, thinkingOptions: [{ id: "high", label: "High" }], defaultThinkingOptionId: "high" }]
          : [],
        modes: [{ id: "default", label: "Default" }],
        defaultModeId: "default",
      },
    ],
  });

  const makeWorkspaceHandle = (id: string, cwd: string, projectId: string | null) => ({
    id,
    directory: cwd,
    current: () => ({ id, projectId, workspaceDirectory: cwd, metadata: workspaceMeta.get(id) ?? {} }),
    refresh: vi.fn(async () => ({ id, projectId, workspaceDirectory: cwd, metadata: workspaceMeta.get(id) ?? {} })),
    setMetadata: vi.fn(async (patch: Record<string, unknown>) => {
      workspaceMeta.set(id, { ...(workspaceMeta.get(id) ?? {}), ...patch });
    }),
    archive: vi.fn(async (...args: unknown[]) => {
      archiveCalls.push({ workspaceId: id, args });
      return { requestId: "req-arch", workspaceId: id, archivedAt: "2026-12-26T05:00:00.000Z", error: null };
    }),
    agents: {
      create: vi.fn(async (req: { config: Record<string, unknown>; labels?: Record<string, string>; title: string; prompt: string }) => {
        agentCounter += 1;
        const agentId = `ag-dispatched-${agentCounter}`;
        const labels = { ...(req.labels ?? {}) };
        createdAgents.push({ id: agentId, workspaceId: id, config: req.config, labels, title: req.title, prompt: req.prompt });
        liveAgents.set(agentId, {
          id: agentId,
          workspaceId: id,
          status: "idle",
          title: req.title,
          provider: String(req.config.provider ?? "antigravity/gemini-4-neon"),
          archivedAt: null,
          createdAt: "2026-12-26T05:00:00.000Z",
          updatedAt: "2026-12-26T05:00:00.000Z",
          labels,
          pendingPermissions: [],
        });
        return { id: agentId, send: vi.fn(async () => undefined) };
      }),
    },
  });

  const api = {
    createdAgents,
    workspaceMeta,
    archiveCalls,
    sendCalls,
    liveAgents,
    workspaceStore,
    createdWorkspaceRequests,
    setAntigravityReady(ready: boolean) { antigravityReady = ready; },
    setIncludeAntigravityProfile(include: boolean) { includeAntigravityProfile = include; },
    setSendShouldFailOnce(fail: boolean) { sendShouldFailOnce = fail; },
    projects: {
      list: vi.fn(async () => ({
        requestId: "r-prj",
        projects: [{ projectId: "prj_repo", projectDisplayName: "Main Repo", projectRootPath: repoDir, projectKind: "git" }],
      })),
      subscribe: vi.fn(() => () => undefined),
    },
    providers: {
      snapshot: vi.fn(async () => buildCatalog()),
      waitForReady: vi.fn(async () => buildCatalog()),
      subscribe: vi.fn(() => () => undefined),
    },
    config: {
      get: vi.fn(async () => ({ requestId: "r-cfg", config: { plugins: {}, daemon: { agentProfiles: getProfiles() } } })),
    },
    workspaces: {
      create: vi.fn(async (req: { metadata?: Record<string, unknown>; source?: { projectId?: string | null; cwd?: string; path?: string } }) => {
        wsCounter += 1;
        const id = `ws-disp-${wsCounter}`;
        const cwd = req.source?.cwd ?? req.source?.path ?? repoDir;
        const projectId = req.source?.projectId ?? null;
        const initialMeta = req.metadata ? { ...req.metadata } : {};
        createdWorkspaceRequests.push({ id, metadata: req.metadata });
        workspaceMeta.set(id, initialMeta);
        workspaceStore.set(id, { id, projectId, workspaceDirectory: cwd, metadata: initialMeta });
        return makeWorkspaceHandle(id, cwd, projectId);
      }),
      list: vi.fn(async () => ({
        requestId: "r-ws",
        entries: [...workspaceStore.values()].map(w => ({ ...w, name: w.id, title: w.id, status: "active" })),
        pageInfo: { nextCursor: null, prevCursor: null, hasMore: false },
      })),
      ref: vi.fn((id: string) => {
        const ws = workspaceStore.get(id);
        return makeWorkspaceHandle(id, ws?.workspaceDirectory ?? repoDir, ws?.projectId ?? null);
      }),
    },
    agents: {
      list: vi.fn(async () => ({
        requestId: "r-ag",
        entries: [...liveAgents.values()].map(agent => ({ agent })),
        pageInfo: { nextCursor: null, prevCursor: null, hasMore: false },
      })),
      ref: vi.fn((id: string) => ({
        id,
        current: () => liveAgents.get(id) ?? null,
        // Real `@getpaseo/client` `PaseoAgentHandle.refresh()` returns `{ agent, project } | null`.
        refresh: vi.fn(async () => {
          const ag = liveAgents.get(id);
          return ag ? { agent: ag, project: null } : null;
        }),
        send: vi.fn(async (text: string, opts?: unknown) => {
          if (sendShouldFailOnce) {
            sendShouldFailOnce = false;
            throw new Error("queue option unsupported");
          }
          sendCalls.push({ agentId: id, text, opts });
        }),
        setMetadata: vi.fn(async () => undefined),
        archive: vi.fn(async () => undefined),
      })),
    },
  };
  return api;
}

function mountHost(paseo: ReturnType<typeof makeOrchestrationPaseo>, opts: { archiveOnDone?: boolean } = {}) {
  const hooks = new Map<string, Array<(payload: unknown, ctx: unknown) => Promise<unknown>>>();
  const server = {
    handle: () => undefined,
    addHook: (name: string, fn: (payload: unknown, ctx: unknown) => Promise<unknown>) => {
      const list = hooks.get(name) ?? [];
      list.push(fn);
      hooks.set(name, list);
      return () => undefined;
    },
    registerSettings: () => ({
      read: async () => ({ status: "ready", values: { language: "zh-CN", archiveOnDone: opts.archiveOnDone ?? true, restoreOnReopen: true } }),
      subscribe: () => () => undefined,
    }),
    registerProvider: () => undefined,
  };
  const cleanup = contribute(server as unknown as PluginServerContext);
  const openSession = async (overrides: Record<string, unknown> = {}) => {
    const handlers = hooks.get("agent.open.before") ?? [];
    const req = {
      agentId: "ag-caller",
      workspaceId: "ws-caller",
      provider: "antigravity",
      cwd: "/tmp",
      reason: "create",
      purpose: "interactive",
      title: "Caller",
      background: false,
      labels: {},
      metadata: {},
      capabilities: { tools: true, disabledTools: [], appendSystemPrompt: true, mcpServers: true },
      tools: [] as AgentToolDefinition[],
      env: {},
      mcpServers: {},
      ...overrides,
    };
    return (await handlers[0]!({ request: req }, { paseo, signal: new AbortController().signal })) as {
      tools: AgentToolDefinition[];
    } | undefined;
  };
  return { openSession, cleanup };
}

describe("Controlled Orchestration Toolset (server/orchestration-tools.ts)", () => {
  let home = "";
  let repoDir = "";
  let prevHome: string | undefined;
  const cleanups: Array<() => Promise<void> | void> = [];

  beforeEach(async () => {
    prevHome = process.env.PASEO_HOME;
    home = await mkdtemp(path.join(tmpdir(), "pn-orch-home-"));
    repoDir = path.join(home, "repo");
    const originDir = path.join(home, "origin.git");
    await mkdir(repoDir, { recursive: true });
    await mkdir(originDir, { recursive: true });
    await git(originDir, ["init", "--bare", "--initial-branch=main"]);
    await git(repoDir, ["init", "--initial-branch=main"]);
    await git(repoDir, ["config", "user.name", "Test Bot"]);
    await git(repoDir, ["config", "user.email", "test@example.com"]);
    await writeFile(path.join(repoDir, "index.ts"), "export const v = 1;\n", "utf8");
    await git(repoDir, ["add", "index.ts"]);
    await git(repoDir, ["commit", "-m", "init"]);
    await git(repoDir, ["remote", "add", "origin", originDir]);
    await git(repoDir, ["push", "-u", "origin", "main"]);
    process.env.PASEO_HOME = home;
    await mkdir(pluginDataRoot({ PASEO_HOME: home }), { recursive: true });
  });

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) await fn();
    if (prevHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = prevHome;
    await rm(home, { recursive: true, force: true });
  });

  it("physically gates tool injection in agent.open.before by orchestrator identity and dispatch-depth < 1", async () => {
    expect(isAuthorizedOrchestrator({})).toBe(false);
    expect(isAuthorizedOrchestrator({ [LABEL_IM_CONNECTION]: "bot-1" })).toBe(true);
    expect(isAuthorizedOrchestrator({ [LABEL_PASEO_ROLE]: "orchestrator" })).toBe(true);
    expect(isAuthorizedOrchestrator({ [LABEL_IM_CONNECTION]: "bot-1", [LABEL_DISPATCH_DEPTH]: "0" })).toBe(true);
    expect(isAuthorizedOrchestrator({ [LABEL_IM_CONNECTION]: "bot-1", [LABEL_DISPATCH_DEPTH]: "1" })).toBe(false);
    expect(isAuthorizedOrchestrator({ [LABEL_PASEO_ROLE]: "orchestrator", [LABEL_DISPATCH_DEPTH]: "2" })).toBe(false);
    // P1-6 strict integer depth checks: empty, whitespace, negative, decimal, NaN all fail closed
    expect(isAuthorizedOrchestrator({ [LABEL_IM_CONNECTION]: "bot-1", [LABEL_DISPATCH_DEPTH]: "" })).toBe(false);
    expect(isAuthorizedOrchestrator({ [LABEL_IM_CONNECTION]: "bot-1", [LABEL_DISPATCH_DEPTH]: "   " })).toBe(false);
    expect(isAuthorizedOrchestrator({ [LABEL_IM_CONNECTION]: "bot-1", [LABEL_DISPATCH_DEPTH]: "-1" })).toBe(false);
    expect(isAuthorizedOrchestrator({ [LABEL_IM_CONNECTION]: "bot-1", [LABEL_DISPATCH_DEPTH]: "0.5" })).toBe(false);
    expect(isAuthorizedOrchestrator({ [LABEL_IM_CONNECTION]: "bot-1", [LABEL_DISPATCH_DEPTH]: "not-a-number" })).toBe(false);

    const paseo = makeOrchestrationPaseo(repoDir);
    const { openSession, cleanup } = mountHost(paseo);
    cleanups.push(cleanup);

    // 1. Regular interactive coding agent -> strictly 12 admin tools, ZERO orchestration tools
    const regular = await openSession({ labels: {} });
    const regularNames = regular!.tools.map(t => t.name);
    expect(regularNames).toHaveLength(12);
    for (const name of ORCHESTRATION_TOOL_NAMES) expect(regularNames).not.toContain(name);

    // 2. Subagent even with im/connection -> strictly 3 read-only tools
    const subagent = await openSession({
      labels: { [LABEL_IM_CONNECTION]: "bot-1", "paseo.parent-agent-id": "parent-1" },
    });
    expect(subagent!.tools.map(t => t.name).sort()).toEqual(["pm_get", "pm_overview", "pm_query"]);

    // 3. Dispatched agent with dispatch-depth=1 even with im/connection -> ZERO orchestration tools (prevents recursion)
    const depth1 = await openSession({
      labels: { [LABEL_IM_CONNECTION]: "bot-1", [LABEL_DISPATCH_DEPTH]: "1" },
    });
    expect(depth1!.tools).toHaveLength(12);
    for (const name of ORCHESTRATION_TOOL_NAMES) expect(depth1!.tools.map(t => t.name)).not.toContain(name);

    // 4. History purpose -> returns undefined
    const historyOpen = await openSession({
      purpose: "history",
      labels: { [LABEL_IM_CONNECTION]: "bot-1" },
    });
    expect(historyOpen).toBeUndefined();

    // 5. Authorized IM bot orchestrator -> 12 admin tools + 3 orchestration tools
    const imBot = await openSession({ labels: { [LABEL_IM_CONNECTION]: "bot-feishu" } });
    const imNames = imBot!.tools.map(t => t.name);
    expect(imNames).toHaveLength(15);
    for (const name of ORCHESTRATION_TOOL_NAMES) expect(imNames).toContain(name);

    // 6. Authorized role=orchestrator with depth=0 -> 15 tools
    const roleOrch = await openSession({
      labels: { [LABEL_PASEO_ROLE]: "orchestrator", [LABEL_DISPATCH_DEPTH]: "0" },
    });
    expect(roleOrch!.tools).toHaveLength(15);
  });

  it("never exposes `labels` on pm_dispatch schema, enforces runtime depth guard, creates task, forces managed labels, defaults to antigravity profile, and writes notify owner metadata", async () => {
    // Schema contract check: `labels` MUST NOT exist in pmDispatchInputSchema
    expect("labels" in pmDispatchInputSchema.shape).toBe(false);
    expect(pmDispatchInputSchema.safeParse({}).success).toBe(false);
    const parsedStrip = pmDispatchInputSchema.parse({
      createTask: { title: "Ship feature" },
      labels: { [LABEL_DISPATCH_DEPTH]: "0", [LABEL_MANAGED_BY]: "forged" },
    } as Record<string, unknown>);
    expect("labels" in parsedStrip).toBe(false);

    // Managed label synthesis check
    const botLabels = buildManagedDispatchLabels({
      callerLabels: { [LABEL_IM_CONNECTION]: "bot-main-01" },
      itemId: "task-123",
      expectsCodeChange: true,
    });
    expect(botLabels).toEqual({
      [LABEL_MANAGED_BY]: "paseo-bot",
      [LABEL_ORCHESTRATOR_BOT_ID]: "bot-main-01",
      [LABEL_NOTIFY_OWNER]: "paseo-bot",
      [LABEL_WAKE_OWNER]: "trigger-bus",
      [LABEL_DISPATCH_DEPTH]: "1",
      [LABEL_TASK_REF]: "task-123",
      [LABEL_EXPECTS_CODE_CHANGE]: "true",
    });

    const roleOnlyLabels = buildManagedDispatchLabels({
      callerLabels: { [LABEL_PASEO_ROLE]: "orchestrator" },
      itemId: "task-456",
      expectsCodeChange: false,
    });
    expect(roleOnlyLabels[LABEL_MANAGED_BY]).toBeUndefined();
    expect(roleOnlyLabels[LABEL_ORCHESTRATOR_BOT_ID]).toBeUndefined();
    expect(roleOnlyLabels[LABEL_NOTIFY_OWNER]).toBeUndefined();
    expect(roleOnlyLabels).toEqual({
      [LABEL_WAKE_OWNER]: "trigger-bus",
      [LABEL_DISPATCH_DEPTH]: "1",
      [LABEL_TASK_REF]: "task-456",
      [LABEL_EXPECTS_CODE_CHANGE]: "false",
    });

    // Write a workflow stage that tries to conflict with `paseo.dispatch-depth` -> server forced labels MUST win!
    await writeFile(
      path.join(pluginDataRoot({ PASEO_HOME: home }), "workflows.json"),
      JSON.stringify({
        revision: 1,
        roles: { orchestrator: "omp-default" },
        workflows: {
          default: "direct",
          items: {
            direct: {
              name: "Direct",
              stages: [{
                id: "run",
                role: "orchestrator",
                labels: { "custom.stage": "yes", [LABEL_DISPATCH_DEPTH]: "0" },
              }],
            },
          },
        },
      }),
      "utf8",
    );

    const paseo = makeOrchestrationPaseo(repoDir);
    const { openSession, cleanup } = mountHost(paseo);
    cleanups.push(cleanup);

    const session = await openSession({ labels: { [LABEL_IM_CONNECTION]: "bot-feishu-01" } });
    const pmDispatch = session!.tools.find(t => t.name === "pm_dispatch")!;
    const pmLaunchStatus = session!.tools.find(t => t.name === "pm_launch_status")!;
    const callerAgent = {
      id: "ag-bot",
      workspaceId: "ws-bot",
      cwd: home,
      parentAgentId: null,
      background: false,
      provider: "antigravity",
      title: "Bot Orchestrator",
      metadata: {},
    };

    // 1. Dispatch via createTask (no profileId -> inherits ready antigravity Gemini profile!)
    const dispatchRes = await pmDispatch.execute(
      {
        createTask: { title: "Build Billing API", body: "Implement endpoint", repoId: "prj_repo", workType: "requirement", priority: "high" },
        expectsCodeChange: true,
        brief: "Ensure full unit tests",
      },
      { agent: callerAgent, paseo: paseo as never, notifications: {} as never, signal: new AbortController().signal },
    );
    expect(dispatchRes.isError).toBeFalsy();
    const receipt = dispatchRes.structuredContent as {
      launchId: string;
      itemId: string;
      stage: string;
      workspaceId: string;
      agentId: string;
      queued: boolean;
      status: string;
      message: string;
    };
    expect(receipt).toMatchObject({
      stage: "run",
      status: "started",
      queued: false,
    });
    expect(receipt.launchId).toMatch(/^dispatch-/);
    expect(receipt.itemId).toBeTruthy();
    expect(receipt.workspaceId).toBeTruthy();
    expect(receipt.agentId).toBeTruthy();

    // Verify forced labels & Gemini inheritance on created agent
    expect(paseo.createdAgents).toHaveLength(1);
    const created = paseo.createdAgents[0]!;
    expect(created.config.provider).toBe("antigravity/gemini-4-neon");
    expect(created.labels).toMatchObject({
      "custom.stage": "yes",
      [LABEL_MANAGED_BY]: "paseo-bot",
      [LABEL_ORCHESTRATOR_BOT_ID]: "bot-feishu-01",
      [LABEL_NOTIFY_OWNER]: "paseo-bot",
      [LABEL_WAKE_OWNER]: "trigger-bus",
      [LABEL_DISPATCH_DEPTH]: "1",
      [LABEL_TASK_REF]: receipt.itemId,
      [LABEL_EXPECTS_CODE_CHANGE]: "true",
    });

    // P1-1: Verify `paseo.notify.owner` was written atomically inside `workspaces.create({ metadata })` on per-task creation!
    expect(paseo.createdWorkspaceRequests[0]?.metadata?.[LABEL_NOTIFY_OWNER]).toBe("paseo-bot");
    expect(paseo.workspaceMeta.get(receipt.workspaceId)?.[LABEL_NOTIFY_OWNER]).toBe("paseo-bot");

    // 2. Runtime secondary guard: if agent somehow carries dispatch-depth=1 or is a subagent, Fail-Closed!
    const depthRejected = await pmDispatch.execute(
      { itemId: receipt.itemId },
      {
        agent: { ...callerAgent, labels: { [LABEL_IM_CONNECTION]: "bot-feishu-01", [LABEL_DISPATCH_DEPTH]: "1" } } as never,
        paseo: paseo as never,
        notifications: {} as never,
        signal: new AbortController().signal,
      },
    );
    expect(depthRejected.isError).toBe(true);
    expect(depthRejected.text).toContain("FORBIDDEN_DISPATCH");

    // 3. pm_launch_status returns enriched live agent state (status, pendingPermissionsCount, archivedAt, queued)
    paseo.liveAgents.get(receipt.agentId)!.status = "waiting";
    paseo.liveAgents.get(receipt.agentId)!.pendingPermissions = [{ id: "perm-1" }, { id: "perm-2" }];
    const statusRes = await pmLaunchStatus.execute(
      { launchId: receipt.launchId },
      { agent: callerAgent, paseo: paseo as never, notifications: {} as never, signal: new AbortController().signal },
    );
    expect(statusRes.isError).toBeFalsy();
    const statusData = statusRes.structuredContent as {
      total: number;
      launch: { status: string; pendingPermissionsCount: number; archivedAt: string | null; queued: boolean };
    };
    expect(statusData.total).toBe(1);
    expect(statusData.launch).toMatchObject({
      status: "waiting",
      pendingPermissionsCount: 2,
      archivedAt: null,
      queued: false,
    });

    // 4. Fallback when antigravity provider is unavailable -> falls back to configured default profile (omp-default)
    paseo.setAntigravityReady(false);
    // Clear provider cache by using a fresh mount with unavailable antigravity
    const fallbackPaseo = makeOrchestrationPaseo(repoDir);
    fallbackPaseo.setAntigravityReady(false);
    const { openSession: openFallback, cleanup: cleanFallback } = mountHost(fallbackPaseo);
    cleanups.push(cleanFallback);
    const fbSession = await openFallback({ labels: { [LABEL_PASEO_ROLE]: "orchestrator" } });
    const fbDispatch = fbSession!.tools.find(t => t.name === "pm_dispatch")!;
    const fbRes = await fbDispatch.execute(
      { itemId: receipt.itemId },
      { agent: callerAgent, paseo: fallbackPaseo as never, notifications: {} as never, signal: new AbortController().signal },
    );
    expect(fbRes.isError).toBeFalsy();
    expect(fallbackPaseo.createdAgents[0]!.config.provider).toBe("omp/deepseek-v4");

    // 5. P2: When antigravity provider is ready WITHOUT a dedicated agentProfile, prefer antigravity default model instead of omp-default!
    const noProfilePaseo = makeOrchestrationPaseo(repoDir);
    noProfilePaseo.setIncludeAntigravityProfile(false);
    const { openSession: openNoProf, cleanup: cleanNoProf } = mountHost(noProfilePaseo);
    cleanups.push(cleanNoProf);
    const npSession = await openNoProf({ labels: { [LABEL_PASEO_ROLE]: "orchestrator" } });
    const npDispatch = npSession!.tools.find(t => t.name === "pm_dispatch")!;
    const npRes = await npDispatch.execute(
      { itemId: receipt.itemId },
      { agent: callerAgent, paseo: noProfilePaseo as never, notifications: {} as never, signal: new AbortController().signal },
    );
    expect(npRes.isError).toBeFalsy();
    expect(noProfilePaseo.createdAgents[0]!.config.provider).toBe("antigravity/gemini-4-neon");
  });

  it("enforces blocked pendingPermissions guard on followup and Fail-Closed git/turn/bound gate on archive in pm_space_action", async () => {
    const paseo = makeOrchestrationPaseo(repoDir);
    const { openSession, cleanup } = mountHost(paseo);
    cleanups.push(cleanup);

    const session = await openSession({ labels: { [LABEL_IM_CONNECTION]: "bot-feishu-01" } });
    const pmDispatch = session!.tools.find(t => t.name === "pm_dispatch")!;
    const pmSpaceAction = session!.tools.find(t => t.name === "pm_space_action")!;
    const callerAgent = {
      id: "ag-bot",
      workspaceId: "ws-bot",
      cwd: home,
      parentAgentId: null,
      background: false,
      provider: "antigravity",
      title: "Bot Orchestrator",
      metadata: {},
    };
    const ctx = { agent: callerAgent, paseo: paseo as never, notifications: {} as never, signal: new AbortController().signal };

    const disp = await pmDispatch.execute(
      { createTask: { title: "Followup & Archive Target", repoId: "prj_repo" } },
      ctx,
    );
    const receipt = disp.structuredContent as { launchId: string; itemId: string; workspaceId: string; agentId: string };

    // 1. P0-1: Real `{ agent, project }` SDK refresh shape with pendingPermissions blocks followup even when `current()` is null
    paseo.liveAgents.get(receipt.agentId)!.pendingPermissions = [{ id: "perm-block-1" }];
    const origRef = paseo.agents.ref;
    paseo.agents.ref = vi.fn((id: string) => {
      const base = origRef(id);
      return { ...base, current: () => null };
    });
    const blockedFollowup = await pmSpaceAction.execute(
      { action: "followup", agentId: receipt.agentId, prompt: "Continue please" },
      ctx,
    );
    paseo.agents.ref = origRef;
    expect(blockedFollowup.isError).toBe(true);
    expect(blockedFollowup.text).toContain("BLOCKED_PENDING_PERMISSION");
    expect(blockedFollowup.structuredContent).toMatchObject({
      ok: false,
      blocked: true,
      reason: "pending_permission",
      pendingPermissionsCount: 1,
    });
    expect(paseo.sendCalls).toHaveLength(0);

    // 1b. P0-6: When inspectLiveAgent returns null (unknown/unreachable agent), followup MUST fail closed (`INSPECT_FAILED`)
    const blindFollowup = await pmSpaceAction.execute(
      { action: "followup", agentId: "ag-unreachable-999", prompt: "Should never send blindly" },
      ctx,
    );
    expect(blindFollowup.isError).toBe(true);
    expect(blindFollowup.text).toContain("INSPECT_FAILED");
    expect(blindFollowup.structuredContent).toMatchObject({
      ok: false,
      blocked: true,
      reason: "inspect_failed",
    });
    expect(paseo.sendCalls).toHaveLength(0);

    // 2. followup succeeds with default activeTurnBehavior="queue" once permission cleared
    paseo.liveAgents.get(receipt.agentId)!.pendingPermissions = [];
    const okFollowup = await pmSpaceAction.execute(
      { action: "followup", launchId: receipt.launchId, prompt: "Add edge case test" },
      ctx,
    );
    expect(okFollowup.isError).toBeFalsy();
    expect(paseo.sendCalls).toHaveLength(1);
    expect(paseo.sendCalls[0]).toMatchObject({
      agentId: receipt.agentId,
      text: "Add edge case test",
      opts: expect.objectContaining({ activeTurnBehavior: "queue" }),
    });

    // 3. archive hard-blocked when git workspace is dirty (never calls workspaces.archive / never forces)
    await writeFile(path.join(repoDir, "uncommitted.ts"), "export const dirty = 1;\n", "utf8");
    const dirtyArchive = await pmSpaceAction.execute(
      { action: "archive", workspaceId: receipt.workspaceId },
      ctx,
    );
    expect(dirtyArchive.isError).toBe(true);
    expect(dirtyArchive.text).toContain("ARCHIVE_BLOCKED");
    expect(dirtyArchive.structuredContent).toMatchObject({
      ok: false,
      blocked: true,
      untrackedFiles: ["uncommitted.ts"],
      requiresHumanConfirmation: true,
    });
    expect(paseo.archiveCalls).toHaveLength(0);

    // Clean working tree, add running turn -> still blocked
    await rm(path.join(repoDir, "uncommitted.ts"));
    paseo.liveAgents.get(receipt.agentId)!.status = "running";
    const runningArchive = await pmSpaceAction.execute(
      { action: "archive", workspaceId: receipt.workspaceId },
      ctx,
    );
    expect(runningArchive.isError).toBe(true);
    expect(runningArchive.structuredContent).toMatchObject({
      ok: false,
      blocked: true,
      activeTurnAgents: [expect.objectContaining({ agentId: receipt.agentId, status: "running" })],
    });
    expect(paseo.archiveCalls).toHaveLength(0);

    // 4. Unpushed local commit blocks archive with exact commit summary
    await writeFile(path.join(repoDir, "orphan.ts"), "export const orphan = 1;\n", "utf8");
    await git(repoDir, ["add", "orphan.ts"]);
    await git(repoDir, ["commit", "-m", "feat: unpushed orphan commit"]);
    paseo.liveAgents.get(receipt.agentId)!.status = "idle";
    const unpushedArchive = await pmSpaceAction.execute(
      { action: "archive", workspaceId: receipt.workspaceId },
      ctx,
    );
    expect(unpushedArchive.isError).toBe(true);
    expect(unpushedArchive.structuredContent).toMatchObject({
      ok: false,
      blocked: true,
      unpushedCommits: [expect.stringContaining("feat: unpushed orphan commit")],
      requiresHumanConfirmation: true,
    });
    expect(paseo.archiveCalls).toHaveLength(0);

    // 5. Push commit -> clean git + idle agent -> archive succeeds WITHOUT force: true
    await git(repoDir, ["push"]);
    const okArchive = await pmSpaceAction.execute(
      { action: "archive", workspaceId: receipt.workspaceId },
      ctx,
    );
    expect(okArchive.isError).toBeFalsy();
    expect(paseo.archiveCalls).toHaveLength(1);
    expect(paseo.archiveCalls[0]).toEqual({ workspaceId: receipt.workspaceId, args: [] });

    // 6. P0-2: Refuses archiving caller's own workspace, external/unmanaged workspace, and bound workspace (even past 500 records!)
    const selfArchive = await pmSpaceAction.execute(
      { action: "archive", workspaceId: callerAgent.workspaceId },
      ctx,
    );
    expect(selfArchive.isError).toBe(true);
    expect(selfArchive.text).toContain("FORBIDDEN_ARCHIVE");
    expect(selfArchive.structuredContent).toMatchObject({ ok: false, blocked: true, reason: "self_workspace" });

    paseo.workspaceStore.set("ws-external-unmanaged", { id: "ws-external-unmanaged", projectId: "prj_repo", workspaceDirectory: repoDir, metadata: {} });
    const externalArchive = await pmSpaceAction.execute(
      { action: "archive", workspaceId: "ws-external-unmanaged" },
      ctx,
    );
    expect(externalArchive.isError).toBe(true);
    expect(externalArchive.text).toContain("FORBIDDEN_ARCHIVE");
    expect(externalArchive.structuredContent).toMatchObject({ ok: false, blocked: true, reason: "unmanaged_workspace" });

    const boundLaunchFile = path.join(pluginDataRoot({ PASEO_HOME: home }), "launches", "bound-launch-0001.json");
    await writeFile(
      boundLaunchFile,
      JSON.stringify({
        launchId: "bound-launch-0001",
        inputHash: "h",
        stage: "started",
        workspaceId: "ws-manual-bound",
        agentId: "ag-bound",
        error: null,
        itemId: receipt.itemId,
        sourceProjectId: "prj_repo",
        projectId: "prj_repo",
        createdAt: "2026-12-26T05:00:00.000Z",
        bound: true,
      }),
      "utf8",
    );
    paseo.workspaceStore.set("ws-manual-bound", { id: "ws-manual-bound", projectId: "prj_repo", workspaceDirectory: repoDir, metadata: {} });
    const boundArchive = await pmSpaceAction.execute(
      { action: "archive", workspaceId: "ws-manual-bound" },
      ctx,
    );
    expect(boundArchive.isError).toBe(true);
    expect(boundArchive.structuredContent).toMatchObject({
      ok: false,
      blocked: true,
      bound: true,
    });
    expect(paseo.archiveCalls).toHaveLength(1);

    // 7. cancel_queued cancels a queued launch cleanly
    const queuedLaunchFile = path.join(pluginDataRoot({ PASEO_HOME: home }), "launches", "queued-launch-0001.json");
    await writeFile(
      queuedLaunchFile,
      JSON.stringify({
        launchId: "queued-launch-0001",
        inputHash: "h",
        stage: "queued",
        workspaceId: receipt.workspaceId,
        agentId: null,
        error: null,
        itemId: receipt.itemId,
        sourceProjectId: "prj_repo",
        projectId: "prj_repo",
        createdAt: "2026-12-26T05:00:00.000Z",
      }),
      "utf8",
    );
    const cancelRes = await pmSpaceAction.execute(
      { action: "cancel_queued", launchId: "queued-launch-0001" },
      ctx,
    );
    expect(cancelRes.isError).toBeFalsy();
    expect(cancelRes.structuredContent).toEqual({
      ok: true,
      action: "cancel_queued",
      launchId: "queued-launch-0001",
    });
  });

  it("delegates restore to launches.restoreArchived and falls back to deferred.enqueue when direct queue send fails", async () => {
    const restoreArchived = vi.fn(async () => ({ restored: true, agentId: "ag-restored", workspaceId: "ws-restored" }));
    const enqueue = vi.fn(async () => ({ messageId: "m1", state: "queued" }));
    const tools = createOrchestrationTools({
      callerLabels: { [LABEL_PASEO_ROLE]: "orchestrator" },
      boards: {} as never,
      taxonomy: {} as never,
      links: {} as never,
      prompts: {} as never,
      stateBus: {} as never,
      launches: {
        records: vi.fn(async () => ({ revision: "1", records: [] })),
        restoreArchived,
      } as never,
      deferred: { enqueue } as never,
      orchestrateNote: vi.fn() as never,
    });
    const spaceAction = tools.find(t => t.name === "pm_space_action")!;
    const callerAgent = {
      id: "ag-bot",
      workspaceId: "ws-bot",
      cwd: home,
      parentAgentId: null,
      background: false,
      provider: "antigravity",
      title: "Bot",
      metadata: {},
    };
    const fakePaseo = {
      agents: {
        ref: vi.fn(() => ({
          current: () => null,
          refresh: vi.fn(async () => ({
            agent: { id: "ag-target", workspaceId: "ws-target", status: "running", pendingPermissions: [] },
            project: null,
          })),
          send: vi.fn(async () => { throw new Error("native queue unavailable"); }),
        })),
      },
    };
    const ctx = { agent: callerAgent, paseo: fakePaseo as never, notifications: {} as never, signal: new AbortController().signal };

    const restoreRes = await spaceAction.execute(
      { action: "restore", workspaceId: "ws-restored", agentId: "ag-restored" },
      ctx,
    );
    expect(restoreRes.isError).toBeFalsy();
    expect(restoreArchived).toHaveBeenCalledWith({ workspaceId: "ws-restored", agentId: "ag-restored" });
    expect(restoreRes.structuredContent).toMatchObject({ ok: true, restored: true, workspaceId: "ws-restored", agentId: "ag-restored" });

    const deferredFollowup = await spaceAction.execute(
      { action: "followup", agentId: "ag-target", prompt: "Queue via deferred fallback" },
      ctx,
    );
    expect(deferredFollowup.isError).toBeFalsy();
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(deferredFollowup.structuredContent).toMatchObject({
      ok: true,
      action: "followup",
      agentId: "ag-target",
      activeTurnBehavior: "queue",
      deliveryMode: "deferred",
    });
  });

  it("keeps shared Space workspace.metadata free of paseo.notify.owner (P1-1), blocks archiving shared Space with active tasks, and syncs spaces.json via SpacesService (P1-5)", async () => {
    // Configure shared per-pool Space mode
    await writeFile(
      path.join(pluginDataRoot({ PASEO_HOME: home }), "workflows.json"),
      JSON.stringify({
        revision: 1,
        space: { mode: "per-pool", isolation: "worktree", concurrent: 2 },
        workflows: {
          default: "direct",
          items: { direct: { name: "Direct", stages: [{ id: "run", role: "orchestrator" }] } },
        },
      }),
      "utf8",
    );

    const paseo = makeOrchestrationPaseo(repoDir);
    const { openSession, cleanup } = mountHost(paseo);
    cleanups.push(cleanup);

    const session = await openSession({ labels: { [LABEL_IM_CONNECTION]: "bot-feishu-01" } });
    const pmDispatch = session!.tools.find(t => t.name === "pm_dispatch")!;
    const pmTask = session!.tools.find(t => t.name === "pm_task")!;
    const pmSpaceAction = session!.tools.find(t => t.name === "pm_space_action")!;
    const callerAgent = {
      id: "ag-bot",
      workspaceId: "ws-bot",
      cwd: home,
      parentAgentId: null,
      background: false,
      provider: "antigravity",
      title: "Bot",
      metadata: {},
    };
    const ctx = { agent: callerAgent, paseo: paseo as never, notifications: {} as never, signal: new AbortController().signal };

    const disp = await pmDispatch.execute(
      { createTask: { title: "Shared Space Task", repoId: "prj_repo" } },
      ctx,
    );
    expect(disp.isError).toBeFalsy();
    const receipt = disp.structuredContent as { itemId: string; workspaceId: string; agentId: string };

    // P1-1: Shared Space metadata MUST NOT be polluted with `paseo.notify.owner`; only the bot-dispatched agent labels carry it.
    expect(paseo.workspaceMeta.get(receipt.workspaceId)?.[LABEL_NOTIFY_OWNER]).toBeUndefined();
    expect(paseo.createdAgents[0]!.labels[LABEL_NOTIFY_OWNER]).toBe("paseo-bot");

    // P1-5: Archiving shared Space while its task is still active (todo) MUST be blocked!
    const activeBlocked = await pmSpaceAction.execute(
      { action: "archive", workspaceId: receipt.workspaceId },
      ctx,
    );
    expect(activeBlocked.isError).toBe(true);
    expect(activeBlocked.structuredContent).toMatchObject({
      ok: false,
      blocked: true,
      reason: "active_tasks_remain",
    });
    expect(paseo.archiveCalls).toHaveLength(0);

    // Mark task done, then archive shared Space -> succeeds and updates spaces.json to state="archived" with log entry!
    await pmTask.execute({ action: "transition", id: receipt.itemId, status: "done" }, ctx);
    const archivedShared = await pmSpaceAction.execute(
      { action: "archive", workspaceId: receipt.workspaceId },
      ctx,
    );
    expect(archivedShared.isError).toBeFalsy();
    const spacesFile = JSON.parse(
      await (await import("node:fs/promises")).readFile(path.join(pluginDataRoot({ PASEO_HOME: home }), "spaces.json"), "utf8"),
    ) as { entries: Record<string, { state: string }>; log: Array<{ reason: string; workspaceId: string }> };
    const matchedEntry = Object.values(spacesFile.entries)[0]!;
    expect(matchedEntry.state).toBe("archived");
    expect(spacesFile.log).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ workspaceId: receipt.workspaceId, reason: "orchestrator-archive" }),
      ]),
    );
  });

  it("blocks archiving a manually bound Space even when >500 newer launch journals push it past the global 500-record cap (P0-2)", async () => {
    const launchesDir = path.join(pluginDataRoot({ PASEO_HOME: home }), "launches");
    await mkdir(launchesDir, { recursive: true });
    // Oldest record (#505): a managed launch + a bound=true record on `ws-past-500`.
    await writeFile(
      path.join(launchesDir, "launch-old-managed.json"),
      JSON.stringify({
        launchId: "launch-old-managed",
        inputHash: "h0",
        stage: "started",
        workspaceId: "ws-past-500",
        agentId: "ag-old-m",
        error: null,
        itemId: "00000000-0000-4000-8000-0000000000a1",
        sourceProjectId: "prj_repo",
        projectId: "prj_repo",
        createdAt: "2026-01-01T00:00:00.000Z",
      }),
      "utf8",
    );
    await writeFile(
      path.join(launchesDir, "launch-old-bound.json"),
      JSON.stringify({
        launchId: "launch-old-bound",
        inputHash: "h1",
        stage: "started",
        workspaceId: "ws-past-500",
        agentId: "ag-old-b",
        error: null,
        itemId: "00000000-0000-4000-8000-0000000000a2",
        sourceProjectId: "prj_repo",
        projectId: "prj_repo",
        createdAt: "2026-01-01T00:00:01.000Z",
        bound: true,
      }),
      "utf8",
    );
    // Write 505 newer unrelated journals so `launches.records()` truncates `ws-past-500` out of the top 500.
    await Promise.all(
      Array.from({ length: 505 }, (_, i) =>
        writeFile(
          path.join(launchesDir, `launch-pad-${String(i).padStart(4, "0")}.json`),
          JSON.stringify({
            launchId: `launch-pad-${String(i).padStart(4, "0")}`,
            inputHash: "hp",
            stage: "started",
            workspaceId: `ws-other-${i}`,
            agentId: `ag-other-${i}`,
            error: null,
            itemId: "00000000-0000-4000-8000-0000000000f9",
            sourceProjectId: "prj_repo",
            projectId: "prj_repo",
            createdAt: `2026-12-26T00:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}.000Z`,
          }),
          "utf8",
        ),
      ),
    );

    const paseo = makeOrchestrationPaseo(repoDir);
    paseo.workspaceStore.set("ws-past-500", { id: "ws-past-500", projectId: "prj_repo", workspaceDirectory: repoDir, metadata: {} });
    const { openSession, cleanup } = mountHost(paseo);
    cleanups.push(cleanup);

    const session = await openSession({ labels: { [LABEL_IM_CONNECTION]: "bot-feishu-01" } });
    const pmSpaceAction = session!.tools.find(t => t.name === "pm_space_action")!;
    const callerAgent = {
      id: "ag-bot",
      workspaceId: "ws-bot",
      cwd: home,
      parentAgentId: null,
      background: false,
      provider: "antigravity",
      title: "Bot",
      metadata: {},
    };
    const res = await pmSpaceAction.execute(
      { action: "archive", workspaceId: "ws-past-500" },
      { agent: callerAgent, paseo: paseo as never, notifications: {} as never, signal: new AbortController().signal },
    );
    expect(res.isError).toBe(true);
    expect(res.structuredContent).toMatchObject({
      ok: false,
      blocked: true,
      reason: "bound_workspace",
      bound: true,
    });
    expect(paseo.archiveCalls).toHaveLength(0);
  });

  it("allows archiving a plugin-managed Space after subtasks were created inside it with bindCurrentSpace=true and all completed (P1-A)", async () => {
    const paseo = makeOrchestrationPaseo(repoDir);
    const { openSession, cleanup } = mountHost(paseo, { archiveOnDone: false });
    cleanups.push(cleanup);

    const session = await openSession({ labels: { [LABEL_IM_CONNECTION]: "bot-feishu-01" } });
    const pmDispatch = session!.tools.find(t => t.name === "pm_dispatch")!;
    const pmTask = session!.tools.find(t => t.name === "pm_task")!;
    const pmSpaceAction = session!.tools.find(t => t.name === "pm_space_action")!;
    const botAgent = {
      id: "ag-bot",
      workspaceId: "ws-bot",
      cwd: home,
      parentAgentId: null,
      background: false,
      provider: "antigravity",
      title: "Bot",
      metadata: {},
    };
    const botCtx = { agent: botAgent, paseo: paseo as never, notifications: {} as never, signal: new AbortController().signal };

    // 1. Dispatch parent task into a plugin-managed Space
    const disp = await pmDispatch.execute(
      { createTask: { title: "Parent Feature", repoId: "prj_repo" } },
      botCtx,
    );
    expect(disp.isError).toBeFalsy();
    const receipt = disp.structuredContent as { itemId: string; workspaceId: string; agentId: string };

    // 2. Inside that managed Space, the dispatched coding agent splits a subtask with `bindCurrentSpace=true` (adds space_task edge to links.json)
    const workerAgent = {
      id: receipt.agentId,
      workspaceId: receipt.workspaceId,
      cwd: repoDir,
      parentAgentId: null,
      background: false,
      provider: "antigravity",
      title: "Worker",
      metadata: {},
    };
    const workerCtx = { agent: workerAgent, paseo: paseo as never, notifications: {} as never, signal: new AbortController().signal };
    const subRes = await pmTask.execute(
      { action: "create", title: "Child Subtask", parentId: receipt.itemId, status: "doing", bindCurrentSpace: true },
      workerCtx,
    );
    expect(subRes.isError).toBeFalsy();
    const childId = (subRes.structuredContent as { task: { id: string } }).task.id;

    // 3. Complete both subtask and parent task, then archive via pm_space_action -> MUST succeed (NOT falsely rejected as bound=true)!
    await pmTask.execute({ action: "transition", id: childId, status: "done" }, workerCtx);
    await pmTask.execute({ action: "transition", id: receipt.itemId, status: "done" }, workerCtx);
    expect(paseo.archiveCalls).toHaveLength(0);

    const archiveRes = await pmSpaceAction.execute(
      { action: "archive", workspaceId: receipt.workspaceId },
      botCtx,
    );
    expect(archiveRes.isError).toBeFalsy();
    expect(archiveRes.structuredContent).toMatchObject({
      ok: true,
      action: "archive",
      workspaceId: receipt.workspaceId,
    });
    expect(paseo.archiveCalls).toHaveLength(1);
    expect(paseo.archiveCalls[0]).toEqual({ workspaceId: receipt.workspaceId, args: [] });
  });
});
