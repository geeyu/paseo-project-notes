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
  isBotInternalWorkspaceMetadata,
  isInternalOrManagedPath,
  isPluginInternalPath,
  isPluginManagedWorkspaceFallbackPath,
  isUserManagedWorkspacePath,
} from "../server/auto-project";
import { checkGitWorkspaceClean, checkWorkspaceArchiveSafety, resolveWorkspaceCwd } from "../server/git-gate";
import {
  buildManagedDispatchLabels,
  isAuthorizedOrchestrator,
  isImSubagent,
  isRestrictedImSession,
  LABEL_EXPECTS_CODE_CHANGE,
  LABEL_IM_CONNECTION,
  LABEL_IM_POLICY_PROFILE,
  LABEL_IM_SUBAGENT,
  LABEL_MANAGED_BY,
  LABEL_PASEO_ROLE,
  LABEL_TASK_TITLE,
  LABEL_WAKE_OWNER,
  ORCHESTRATION_TOOL_NAMES,
} from "../server/orchestration-tools";
import { TaskLifecycle } from "../server/lifecycle";
import { StateReconciler } from "../server/reconciler";
import { BoardStore, pluginDataRoot } from "../server/store";
import { TaxonomyStore } from "../server/taxonomy";
import { LinkStore } from "../server/links";
import { SpacesService } from "../server/spaces";
import { WorkspaceStateBus } from "../server/state-bus";
import { WorkflowStore } from "../server/workflows";
import { isPlaceholderSpaceName, isRawInternalId } from "../shared/display-labels";

const execFileAsync = promisify(execFile);

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Fusion Test",
      GIT_AUTHOR_EMAIL: "fusion@example.com",
      GIT_COMMITTER_NAME: "Fusion Test",
      GIT_COMMITTER_EMAIL: "fusion@example.com",
      GIT_TERMINAL_PROMPT: "0",
    },
  });
  return stdout.trim();
}

describe("cross-plugin fusion (paseo-project-notes × paseo-bot)", () => {
  let home: string;
  let prevPaseoHome: string | undefined;
  const cleanups: Array<() => Promise<void> | void> = [];

  beforeEach(async () => {
    home = await mkdtemp(path.join(tmpdir(), "notes-fusion-"));
    prevPaseoHome = process.env.PASEO_HOME;
    process.env.PASEO_HOME = home;
  });

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
    if (prevPaseoHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = prevPaseoHome;
    await rm(home, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it("classifies managed fallback workspaces vs plugin internal dirs vs bot metadata accurately (P0-3)", () => {
    const dataRoot = pluginDataRoot();
    const managedFallback = path.join(dataRoot, "managed-workspaces", "task-abc12345");
    const designFallback = path.join(dataRoot, "design-workspaces", "design-abc12345");
    const reconcileScratch = path.join(dataRoot, "reconcile");
    const userManaged = path.join(home, "workspaces", "wks_12345678");

    expect(isPluginManagedWorkspaceFallbackPath(managedFallback)).toBe(true);
    expect(isPluginManagedWorkspaceFallbackPath(designFallback)).toBe(true);
    expect(isPluginInternalPath(managedFallback)).toBe(false);
    expect(isPluginInternalPath(designFallback)).toBe(false);
    expect(isUserManagedWorkspacePath(managedFallback)).toBe(true);
    expect(isUserManagedWorkspacePath(designFallback)).toBe(true);
    expect(isInternalOrManagedPath(managedFallback)).toBe(true);
    expect(isInternalOrManagedPath(designFallback)).toBe(true);

    expect(isPluginInternalPath(reconcileScratch)).toBe(true);
    expect(isUserManagedWorkspacePath(reconcileScratch)).toBe(false);
    expect(isUserManagedWorkspacePath(userManaged)).toBe(true);

    expect(isBotInternalWorkspaceMetadata({ "paseo-bot.kind": "bot-space" })).toBe(true);
    expect(isBotInternalWorkspaceMetadata({ "paseo-bot.kind": "image-subagent" })).toBe(true);
    expect(isBotInternalWorkspaceMetadata({ "project-notes.poolId": "pool:abc" })).toBe(false);
    expect(isBotInternalWorkspaceMetadata(null)).toBe(false);

    expect(isRawInternalId("dispatch-m9abc12345")).toBe(true);
    expect(isRawInternalId("orchestrator-0123abcd")).toBe(true);
    expect(isPlaceholderSpaceName("design-workspaces")).toBe(true);
  });

  it("hydrates projectless Space cwd via agents.ref and enforces fail-closed active-turn checks (P0-1, P0-2, P0-8)", async () => {
    // Place a managed workspace inside a parent directory initialized as a git repo (simulating `$HOME/.git`).
    await git(home, ["init"]);
    await writeFile(path.join(home, "dotfile.txt"), "dirty parent file\n", "utf8");
    const managedDir = path.join(home, "workspaces", "wks_projless_01");
    await mkdir(managedDir, { recursive: true });
    await writeFile(path.join(managedDir, "notes.md"), "scratch\n", "utf8");

    // Parent `.git` must NOT poison managed non-git directory.
    const gitCheck = await checkGitWorkspaceClean(managedDir, { bypassCache: true });
    expect(gitCheck.isGitRepo).toBe(false);
    expect(gitCheck.clean).toBe(true);

    // Real Paseo 0.22.x omits projectless workspaces & agents from workspaces.list()/ref().refresh() and agents.list().
    let liveStatus = "idle";
    let shouldThrow = false;
    const projectlessHost = {
      workspaces: {
        ref: () => ({ current: () => null, refresh: async () => null }),
        list: async () => ({ entries: [] }),
      },
      agents: {
        list: async () => ({ entries: [] }),
        ref: (id: string) => ({
          current: () => null,
          refresh: async () => {
            if (shouldThrow) throw new Error("agent refresh timeout");
            return {
              agent: {
                id,
                workspaceId: "wks_projless_01",
                cwd: managedDir,
                status: liveStatus,
                archivedAt: null,
              },
            };
          },
        }),
      },
    };

    const resolved = await resolveWorkspaceCwd(projectlessHost, "wks_projless_01", {
      candidateAgentIds: ["ag_projless_01"],
    });
    expect(resolved.found).toBe(true);
    expect(resolved.cwd).toBe(managedDir);

    const sampleRecord = {
      launchId: "l1",
      itemId: null,
      stage: "started" as const,
      workspaceId: "wks_projless_01",
      agentId: "ag_projless_01",
      error: null,
      at: new Date().toISOString(),
      bound: false,
      archivedAt: null,
    };

    // Idle projectless Space -> safe to archive!
    const safeIdle = await checkWorkspaceArchiveSafety({
      workspaceId: "wks_projless_01",
      paseo: projectlessHost,
      records: [sampleRecord],
    });
    expect(safeIdle.safe).toBe(true);
    expect(safeIdle.cwd).toBe(managedDir);

    // Active turn on projectless agent omitted from agents.list() -> FAIL CLOSED!
    liveStatus = "waiting_permission";
    const blockedActive = await checkWorkspaceArchiveSafety({
      workspaceId: "wks_projless_01",
      paseo: projectlessHost,
      records: [sampleRecord],
    });
    expect(blockedActive.safe).toBe(false);
    expect(blockedActive.activeTurnAgents).toHaveLength(1);
    expect(blockedActive.activeTurnAgents[0]?.agentId).toBe("ag_projless_01");

    // Agent probe error -> FAIL CLOSED!
    shouldThrow = true;
    const blockedErr = await checkWorkspaceArchiveSafety({
      workspaceId: "wks_projless_01",
      paseo: projectlessHost,
      records: [sampleRecord],
    });
    expect(blockedErr.safe).toBe(false);
    expect(blockedErr.reasons.some(r => r.includes("Unable to verify active turn"))).toBe(true);
  });

  it("isolates im/subagent & restricted IM profiles, injects Orchestrator vs Worker protocols, and blocks bot reconciler noise (P0-4, P0-7, P1-2)", async () => {
    expect(isImSubagent({ [LABEL_IM_SUBAGENT]: "image-generator" })).toBe(true);
    expect(isRestrictedImSession({ [LABEL_IM_CONNECTION]: "feishu-group", [LABEL_IM_POLICY_PROFILE]: "ops_triage_readonly" })).toBe(true);
    expect(isRestrictedImSession({ [LABEL_IM_CONNECTION]: "feishu-group", [LABEL_IM_POLICY_PROFILE]: "standard" })).toBe(true);
    expect(isRestrictedImSession({ [LABEL_IM_CONNECTION]: "feishu-dm", [LABEL_IM_POLICY_PROFILE]: "personal_admin", [LABEL_PASEO_ROLE]: "orchestrator" })).toBe(false);
    expect(isAuthorizedOrchestrator({ [LABEL_IM_CONNECTION]: "feishu-group", [LABEL_IM_POLICY_PROFILE]: "ops_triage_readonly" })).toBe(false);
    expect(isAuthorizedOrchestrator({ [LABEL_IM_CONNECTION]: "feishu-dm", [LABEL_IM_SUBAGENT]: "image-generator" })).toBe(false);
    expect(isAuthorizedOrchestrator({ [LABEL_IM_CONNECTION]: "feishu-dm", [LABEL_IM_POLICY_PROFILE]: "personal_admin", [LABEL_PASEO_ROLE]: "orchestrator" })).toBe(true);

    const hooks = new Map<string, Array<(payload: unknown, ctx: unknown) => Promise<unknown>>>();
    const fakeServer = {
      handle: () => {},
      registerSettings: () => ({ read: async () => ({ status: "ready", values: { archiveOnDone: true, restoreOnReopen: true } }) }),
      addHook: (name: string, fn: (payload: unknown, ctx: unknown) => Promise<unknown>) => {
        const list = hooks.get(name) ?? [];
        list.push(fn);
        hooks.set(name, list);
        return () => {};
      },
    } as unknown as PluginServerContext;

    const fakePaseo = {
      projects: { list: async () => ({ projects: [] }) },
      workspaces: {
        list: async () => ({ entries: [] }),
        ref: () => ({ current: () => null, refresh: async () => null, setMetadata: async () => {} }),
      },
      agents: {
        list: async () => ({ entries: [] }),
        ref: () => ({ current: () => null, refresh: async () => null, setMetadata: async () => {} }),
      },
    };

    const dispose = contribute(fakeServer);
    cleanups.push(() => dispose());

    const runOpen = async (labels: Record<string, string>, workspaceId = "wks_test_open") => {
      const handler = hooks.get("agent.open.before")?.[0];
      expect(handler).toBeDefined();
      return (await handler!(
        {
          request: {
            purpose: "interactive",
            background: false,
            workspaceId,
            agentId: "ag_open_1",
            cwd: path.join(home, "bot-dir"),
            title: "Bot Chat",
            labels,
            tools: [] as AgentToolDefinition[],
            capabilities: { appendSystemPrompt: true },
          },
        },
        { paseo: fakePaseo },
      )) as { tools?: AgentToolDefinition[]; appendSystemPrompt?: string[] } | undefined;
    };

    // 1. im/subagent receives ZERO tools and ZERO system prompt
    const imgSubRes = await runOpen({ [LABEL_IM_SUBAGENT]: "image-generator" }, "wks_img_1");
    expect(imgSubRes).toBeUndefined();

    // 2. Restricted IM group bot receives ONLY read-only pm_* tools and NO orchestration/write tools
    const groupRes = await runOpen({ [LABEL_IM_CONNECTION]: "feishu-grp", [LABEL_IM_POLICY_PROFILE]: "ops_triage_readonly" }, "wks_grp_1");
    const groupTools = (groupRes?.tools ?? []).map(t => t.name);
    expect(groupTools.sort()).toEqual(["pm_get", "pm_overview", "pm_query"]);
    expect(groupRes?.appendSystemPrompt).toBeUndefined();

    // 3. personal_admin orchestrator receives orchestration tools + Orchestrator Protocol (NOT dev bindCurrentSpace prompt)
    const orchRes = await runOpen(
      { [LABEL_IM_CONNECTION]: "feishu-dm", [LABEL_IM_POLICY_PROFILE]: "personal_admin", [LABEL_PASEO_ROLE]: "orchestrator" },
      "wks_bot_ctrl",
    );
    const orchTools = (orchRes?.tools ?? []).map(t => t.name);
    for (const toolName of ORCHESTRATION_TOOL_NAMES) {
      expect(orchTools).toContain(toolName);
    }
    const orchPrompt = (orchRes?.appendSystemPrompt ?? []).join("\n");
    expect(orchPrompt).toContain("[Project Notes · Orchestrator Dispatch Protocol]");
    expect(orchPrompt).not.toContain('pm_task(action="create", status="doing", bindCurrentSpace=true)');

    // 4. Bot-dispatched worker receives developer self-tracking + [PASEO_DONE] signal protocol
    const workerRes = await runOpen(
      { [LABEL_MANAGED_BY]: "paseo-bot", [LABEL_WAKE_OWNER]: "trigger-bus" },
      "wks_worker_1",
    );
    const workerTools = (workerRes?.tools ?? []).map(t => t.name);
    expect(workerTools).toContain("pm_task");
    expect(workerTools).not.toContain("pm_dispatch");
    const workerPrompt = (workerRes?.appendSystemPrompt ?? []).join("\n");
    expect(workerPrompt).toContain("[PASEO_DONE]");
    expect(workerPrompt).toContain("[PASEO_NEED_HUMAN]");
    expect(workerPrompt).toContain("[PASEO_BLOCKED]");

    // 5. buildManagedDispatchLabels stamps sanitized taskTitle + expectsCodeChange
    const labels = buildManagedDispatchLabels({
      callerLabels: { [LABEL_IM_CONNECTION]: "feishu-dm" },
      itemId: "11111111-2222-4333-8444-555555555555",
      taskTitle: "  修复移动端滚动抖动与无项目归档拦截  ",
      expectsCodeChange: false,
    });
    expect(labels[LABEL_TASK_TITLE]).toBe("修复移动端滚动抖动与无项目归档拦截");
    expect(labels[LABEL_EXPECTS_CODE_CHANGE]).toBe("false");
  });

  it("prevents StateReconciler from touching bot control sessions or auto-marking TriggerBus worker tasks done (P0-4, P0-6)", async () => {
    const store = new BoardStore();
    const taxonomy = new TaxonomyStore();
    const links = new LinkStore();
    const stateBus = new WorkspaceStateBus();
    cleanups.push(() => store.close());

    const created = await store.write({
      projectId: "__inbox__",
      requestId: "req-bot-worker-task",
      operation: {
        type: "create",
        fields: { kind: "task", title: "Bot Dispatched Research", body: "", priority: "normal", pinned: false, status: "doing" },
      },
    });
    const taskId = created.itemId;
    await links.link({ fromType: "space", fromId: "wks_bot_worker", toType: "task", toId: taskId, relation: "space_task" });

    const reconciler = new StateReconciler({
      boards: store,
      taxonomy,
      links,
      stateBus,
      allowAutoLlm: true,
      // Even if semantic planner insists on transitioning to done, bot-managed worker must NOT auto-done!
      planWithLlm: async () => ({
        shouldRegisterTask: false,
        summaryText: "Research completed and verified",
        taskUpdates: [{
          taskId,
          status: "done",
          autoSummary: "Research completed",
          reason: "verified",
        }],
        designUpdates: [],
      }),
    });
    cleanups.push(() => reconciler.stop());

    const wsDir = path.join(home, "workspaces", "wks_bot_worker");
    await mkdir(wsDir, { recursive: true });

    // A. Bot control session -> skipped completely via agents.ref hydration
    const botCtrlPaseo = {
      workspaces: { list: async () => ({ entries: [] }), ref: () => ({ current: () => null, refresh: async () => null }) },
      agents: {
        list: async () => ({ entries: [] }),
        ref: () => ({
          current: () => null,
          refresh: async () => ({
            agent: {
              id: "ag_ctrl",
              workspaceId: "wks_bot_ctrl",
              cwd: wsDir,
              status: "idle",
              labels: { [LABEL_IM_CONNECTION]: "feishu-dm", [LABEL_PASEO_ROLE]: "orchestrator" },
            },
          }),
        }),
      },
    };
    const ctrlReport = await reconciler.reconcileWorkspace({
      workspaceId: "wks_bot_ctrl",
      agentId: "ag_ctrl",
      trigger: "agent.turn.after",
      paseo: botCtrlPaseo,
    });
    expect(ctrlReport.skippedReason).toBe("orchestrator_or_bot_session");
    expect(ctrlReport.aiStatus).toBe("skipped");

    // B. Bot-managed worker (omitted from agents.list, hydrated via agents.ref) -> never auto-transitions to done
    const workerPaseo = {
      workspaces: { list: async () => ({ entries: [] }), ref: () => ({ current: () => null, refresh: async () => null }) },
      agents: {
        list: async () => ({ entries: [] }),
        ref: () => ({
          current: () => null,
          refresh: async () => ({
            agent: {
              id: "ag_worker",
              workspaceId: "wks_bot_worker",
              cwd: wsDir,
              status: "idle",
              labels: { [LABEL_MANAGED_BY]: "paseo-bot", [LABEL_WAKE_OWNER]: "trigger-bus" },
            },
          }),
          timeline: {
            refetch: async () => ({
              entries: [
                { item: { type: "user_message", text: "Research this topic" } },
                { item: { type: "assistant_message", text: "Completed full analysis and verified all findings thoroughly across every module in detail." } },
              ],
            }),
          },
        }),
      },
    };
    await reconciler.reconcileWorkspace({
      workspaceId: "wks_bot_worker",
      agentId: "ag_worker",
      trigger: "agent.turn.after",
      paseo: workerPaseo as never,
    });

    const boardAfter = await store.read("__inbox__");
    const taskAfter = boardAfter.items.find(i => i.id === taskId);
    expect(taskAfter?.status).toBe("doing");
    expect(taskAfter?.autoSummary).toBe("Research completed");
  });

  it("warns on shared Space active tasks in workspace.archive.before and reconciles spaces.json on workspace.archive.after (P0-5, P0-8)", async () => {
    const hooks = new Map<string, Array<(payload: unknown, ctx: unknown) => Promise<unknown>>>();
    const fakeServer = {
      handle: () => {},
      registerSettings: () => ({ read: async () => ({ status: "ready", values: { archiveOnDone: true, restoreOnReopen: true } }) }),
      addHook: (name: string, fn: (payload: unknown, ctx: unknown) => Promise<unknown>) => {
        const list = hooks.get(name) ?? [];
        list.push(fn);
        hooks.set(name, list);
        return () => {};
      },
    } as unknown as PluginServerContext;

    const fakePaseo = {
      projects: { list: async () => ({ projects: [] }) },
      workspaces: { list: async () => ({ entries: [] }), ref: () => ({ current: () => null, refresh: async () => null }) },
      agents: { list: async () => ({ entries: [] }), ref: () => ({ current: () => null, refresh: async () => null }) },
    };

    const dispose = contribute(fakeServer);
    cleanups.push(() => dispose());

    // Seed an active shared Space in spaces.json + an active linked task.
    const spaces = new SpacesService();
    const wfConfig = (await new WorkflowStore().read()).config;
    await spaces.ensureSpace(
      fakePaseo as never,
      wfConfig,
      {
        key: "pool:shared-1",
        title: "Shared Pool Space",
        projectId: null,
        projectPath: null,
        projectKind: "directory",
        poolId: "shared-1",
        isolation: "managed",
      },
      async () => ({ id: "wks_shared_active" }),
    );
    const store = new BoardStore();
    cleanups.push(() => store.close());
    const taskRes = await store.write({
      projectId: "__inbox__",
      requestId: "req-shared-active-task",
      operation: {
        type: "create",
        fields: { kind: "task", title: "Unfinished Shared Task", body: "", priority: "normal", pinned: false, status: "doing" },
      },
    });
    const links = new LinkStore();
    await links.link({ fromType: "space", fromId: "wks_shared_active", toType: "task", toId: taskRes.itemId, relation: "space_task" });

    // workspace.archive.before warns that 1 active task remains in this shared Space!
    const beforeHandler = hooks.get("workspace.archive.before")?.[0];
    const beforeOut = (await beforeHandler!(
      { workspace: { id: "wks_shared_active", cwd: path.join(home, "workspaces", "wks_shared_active"), metadata: {} } },
      { paseo: fakePaseo },
    )) as { warnings?: Array<{ code?: string; message: string }> } | undefined;
    expect(beforeOut?.warnings?.some(w => w.code === "project-notes.active-tasks-remain")).toBe(true);

    // workspace.archive.after synchronizes external archive into spaces.json!
    const afterHandler = hooks.get("workspace.archive.after")?.[0];
    await afterHandler!(
      { workspace: { id: "wks_shared_active", metadata: {} } },
      { paseo: fakePaseo },
    );
    const updatedSpaces = await spaces.read();
    expect(updatedSpaces.entries["pool:shared-1"]?.state).toBe("archived");
  });

  it("closes all Round-1 review P1 gaps: fresh in-place git edit detection, PluginHookAgent label-less filtering, bot-space zero-side-effect reconcile skip, and TaskLifecycle warning-block integrity", async () => {
    // 1. P1-1: Modifying an existing tracked file in-place immediately after a clean check MUST be detected (zero stale clean cache).
    const repo = path.join(home, "inplace-repo");
    await mkdir(path.join(repo, "src"), { recursive: true });
    await git(repo, ["init"]);
    await writeFile(path.join(repo, "src", "app.ts"), "export const v = 1;\n", "utf8");
    await git(repo, ["add", "."]);
    await git(repo, ["commit", "-m", "init"]);
    // Add a dummy remote ref so HEAD is not flagged as unpushed
    const headSha = await git(repo, ["rev-parse", "HEAD"]);
    await git(repo, ["update-ref", "refs/remotes/origin/main", headSha]);

    const cleanFirst = await checkGitWorkspaceClean(repo);
    expect(cleanFirst.clean).toBe(true);
    // In-place edit inside subdirectory (does NOT mutate stat(repo) or .git/*!)
    await writeFile(path.join(repo, "src", "app.ts"), "export const v = 2;\n", "utf8");
    const dirtyImmediate = await checkGitWorkspaceClean(repo);
    expect(dirtyImmediate.clean).toBe(false);
    expect(dirtyImmediate.dirtyFiles.some(f => f.includes("src/app.ts"))).toBe(true);

    // 2. P1-2: StateReconciler exits BEFORE timeline/git/LAST_HEAD on `paseo-bot.kind` bot-space even when agent has NO labels.
    const store = new BoardStore();
    const taxonomy = new TaxonomyStore();
    const links = new LinkStore();
    cleanups.push(() => store.close());
    let timelineCalls = 0;
    let setMetaCalls = 0;
    let probeGitCalls = 0;
    const reconciler = new StateReconciler({
      boards: store,
      taxonomy,
      links,
      probeGit: async () => {
        probeGitCalls += 1;
        return null;
      },
    });
    cleanups.push(() => reconciler.stop());
    const botSpaceReport = await reconciler.reconcileWorkspace({
      workspaceId: "wks_bot_space_meta",
      agentId: "ag_unlabeled_ui",
      trigger: "agent.turn.after",
      paseo: {
        workspaces: {
          list: async () => ({ entries: [] }),
          ref: () => ({
            current: () => ({ id: "wks_bot_space_meta", workspaceDirectory: repo, metadata: { "paseo-bot.kind": "bot-space" } }),
            refresh: async () => ({ id: "wks_bot_space_meta", workspaceDirectory: repo, metadata: { "paseo-bot.kind": "bot-space" } }),
            setMetadata: async () => { setMetaCalls += 1; },
          }),
        },
        agents: {
          list: async () => ({ entries: [] }),
          ref: () => ({
            current: () => null,
            refresh: async () => ({ agent: { id: "ag_unlabeled_ui", workspaceId: "wks_bot_space_meta", status: "idle", labels: {} } }),
            timeline: {
              refetch: async () => { timelineCalls += 1; return { entries: [] }; },
            },
          }),
        },
      } as never,
    });
    expect(botSpaceReport.skippedReason).toBe("orchestrator_or_bot_session");
    expect(timelineCalls).toBe(0);
    expect(probeGitCalls).toBe(0);
    expect(setMetaCalls).toBe(0);

    // 3. P2-1: Restricted IM profile fails closed unconditionally even if `paseo.role=orchestrator` is also present.
    expect(isRestrictedImSession({ [LABEL_IM_POLICY_PROFILE]: "ops_triage_readonly", [LABEL_PASEO_ROLE]: "orchestrator" })).toBe(true);
    expect(isAuthorizedOrchestrator({ [LABEL_IM_CONNECTION]: "feishu-grp", [LABEL_IM_POLICY_PROFILE]: "standard", [LABEL_PASEO_ROLE]: "orchestrator" })).toBe(false);

    // 4. P1-3: TaskLifecycle.archive returns false on warning-blocked workspace archive without falling back to agent archive or marking launch archived.
    let agentArchiveCalls = 0;
    let markArchivedCalls = 0;
    const fakeLaunches = {
      records: async () => ({
        records: [{
          launchId: "launch-warn-block",
          itemId: "task-warn-block",
          stage: "started" as const,
          workspaceId: "wks_warn_block",
          agentId: "ag_warn_block",
          bound: false,
          archivedAt: null,
          error: null,
          at: new Date().toISOString(),
        }],
      }),
      markArchived: async () => { markArchivedCalls += 1; },
    };
    const lc = new TaskLifecycle(
      fakeLaunches as never,
      async () => ({ archiveOnDone: true, restoreOnReopen: true }),
      {
        checkGit: async () => ({
          isGitRepo: false,
          isLinkedWorktree: false,
          clean: true,
          timedOut: false,
          cwd: home,
          branch: null,
          dirtyFiles: [],
          untrackedFiles: [],
          unpushedCommits: [],
          compareRef: null,
          stashCount: 0,
          stashes: [],
          reasons: [],
          error: null,
        }),
      },
    );
    lc.schedule("task-warn-block", "done", {
      workspaces: {
        ref: () => ({
          current: () => ({ id: "wks_warn_block", workspaceDirectory: home, projectId: null }),
          refresh: async () => ({ id: "wks_warn_block", workspaceDirectory: home, projectId: null }),
          archive: async () => ({
            archivedAt: null,
            warnings: [{ code: "project-notes.open-decisions", message: "1 open design decision" }],
          }),
        }),
      },
      agents: {
        ref: () => ({
          current: () => ({ id: "ag_warn_block", status: "idle", labels: {} }),
          refresh: async () => ({ agent: { id: "ag_warn_block", status: "idle", labels: {} } }),
          archive: async () => { agentArchiveCalls += 1; },
        }),
      },
    } as never);
    await lc.stop();
    expect(agentArchiveCalls).toBe(0);
    expect(markArchivedCalls).toBe(0);
  });
});
