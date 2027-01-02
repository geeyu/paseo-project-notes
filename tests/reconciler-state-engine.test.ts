import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AdminService } from "../server/admin-service";
import { designDir, PathError } from "../server/canvas/paths";
import * as canvasStore from "../server/canvas/store";
import { undoReconcileDesignInputSchema, reopenDecisionRpc } from "../shared/reconcile";
import { LaunchService, LaunchStore } from "../server/launch";
import { TaskLifecycle } from "../server/lifecycle";
import { LinkStore } from "../server/links";
import {
  buildReconcilePrompt,
  createDefaultStockReconcileRules,
  createDefaultWorkspaceReconcileRules,
  designDeliveryConvergenceRule,
  LlmPlanner,
  probeGitVerificationSignals,
  reconcilePlanSchema,
  runReconcilePipeline,
  StateReconciler,
  taskDeliveredCompletionRule,
  VerificationGuard,
  type ReconcileRule,
  type StockReconcileContext,
} from "../server/reconciler";
import { readDesignMeta } from "../server/design-library";
import { WorkspaceStateBus } from "../server/state-bus";
import { BoardStore } from "../server/store";
import { TaxonomyStore } from "../server/taxonomy";
import { closeUnifiedDb, openUnifiedDb } from "../server/unified-db";
import { appendTaskSummary, clearMachineNoiseAutoSummary, listTaskSummaries, MAX_TASK_SUMMARIES_PER_TASK } from "../server/store/summaries";
import { SpaceContextProjection } from "../server/projections/space-context-projection";
import { WorkspaceTitleCache } from "../server/workspace-titles";
import { INBOX_PROJECT_ID } from "../shared/schema";
import { WORKSPACE_META_KEYS } from "../shared/space-checklist-schema";

const cleanupDirs: string[] = [];
const openStores: BoardStore[] = [];

async function makeEnv() {
  const dir = await mkdtemp(path.join(tmpdir(), "pn-reconcile-"));
  cleanupDirs.push(dir);
  const env = { ...process.env, PASEO_HOME: dir };
  const pluginData = path.join(dir, "plugin-data", "paseo-project-notes");
  const boards = new BoardStore(path.join(pluginData, "boards"));
  openStores.push(boards);
  const taxonomy = new TaxonomyStore(pluginData);
  const links = new LinkStore({ env });
  const stateBus = new WorkspaceStateBus();
  return { dir, env, pluginData, boards, taxonomy, links, stateBus };
}

afterEach(async () => {
  while (openStores.length) openStores.pop()!.close();
  while (cleanupDirs.length) {
    const dir = cleanupDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("Self-Reconciling State Engine (v0.23.0)", () => {
  it("supports full 6-state design lifecycle, evidence-backed decision convergence, human locks, and 1-click undo", async () => {
    const { env, boards, taxonomy, links, stateBus } = await makeEnv();
    const admin = new AdminService({ env, boards, taxonomy, links, stateBus });

    const created = await admin.createDesign({
      slug: "reconcile-demo",
      title: "Reconcile Demo",
      archetype: "spec",
      artboards: [{ id: "arch", title: "Architecture", width: 1440 }],
      bindCurrentSpace: false,
    });
    const dir = created.directory;

    // Add 2 open decisions: one human-resolved later, one converged by reconciler.
    const d1 = await admin.mutateDesign({
      op: "add_decision",
      designId: created.designId,
      id: "d-user01",
      title: "Database choice",
      options: [{ id: "sqlite", label: "SQLite", recommended: true }, { id: "pg", label: "PostgreSQL" }],
    });
    expect(d1).toBeTruthy();
    await admin.mutateDesign({
      op: "add_decision",
      designId: created.designId,
      id: "d-auto02",
      title: "Cache TTL",
      options: [{ id: "ttl-60", label: "60s", recommended: true }, { id: "ttl-300", label: "300s" }],
    });

    // Submit review → in_review.
    await admin.transitionDesign({ designId: created.designId, action: "submit_review" });
    // Human resolves d-user01.
    await canvasStore.resolveDecision(dir, "reconcile-demo", { decisionId: "d-user01", chosenOptionId: "sqlite", resolutionNote: "Keep local" }, "2026-12-25T10:00:00.000Z", created.key, env);

    // Agent/reconciler MUST be blocked from overwriting the human-resolved decision.
    await expect(admin.mutateDesign({
      op: "converge_decision",
      designId: created.designId,
      decisionId: "d-user01",
      status: "converged",
      chosenOptionId: "pg",
      resolutionNote: "Try override",
    })).rejects.toThrow("FORBIDDEN_AGENT_ACTION");

    // Reconciler advances design in_review → delivered and settles remaining open decision d-auto02.
    const rec = await canvasStore.reconcileDesignWorkflow(
      dir,
      "reconcile-demo",
      {
        targetState: "delivered",
        actor: "reconciler",
        reason: "代码已提交验收通过",
        evidence: { commit: "abc1234", quote: "验收通过直接上线" },
        delivery: { commit: "abc1234", summary: "v0.23.0 shipped" },
        convergeRemainingOpen: true,
      },
      "2026-12-25T10:05:00.000Z",
      created.key,
      env,
    );
    expect(rec.changed).toBe(true);
    expect(rec.workflow.state).toBe("delivered");
    expect(rec.settledDecisionIds).toEqual(["d-auto02"]);
    expect(rec.workflow.decisions.find(d => d.id === "d-user01")?.chosenOptionId).toBe("sqlite");
    expect(rec.workflow.decisions.find(d => d.id === "d-auto02")?.status).toBe("resolved");
    expect(rec.workflow.delivery?.commit).toBe("abc1234");

    // One-click undo restores `in_review`, reopens d-auto02 (keeps d-user01 untouched), and sets userLockedState=true.
    const undone = await canvasStore.undoLastReconcile(dir, "reconcile-demo", { reopenDecisions: true }, "2026-12-25T10:06:00.000Z", created.key, env);
    expect(undone.restoredState).toBe("in_review");
    expect(undone.reopenedDecisions).toBe(1);
    expect(undone.workflow.userLockedState).toBe(true);
    expect(undone.workflow.decisions.find(d => d.id === "d-user01")?.status).toBe("resolved");
    expect(undone.workflow.decisions.find(d => d.id === "d-auto02")?.status).toBe("open");

    // Subsequent reconciler attempt respects userLockedState and makes zero changes.
    const blocked = await canvasStore.reconcileDesignWorkflow(
      dir,
      "reconcile-demo",
      { targetState: "delivered", actor: "reconciler", reason: "Auto retry" },
      "2026-12-25T10:07:00.000Z",
      created.key,
      env,
    );
    expect(blocked.changed).toBe(false);
    expect(blocked.workflow.state).toBe("in_review");

    // Agent transitions without `force` MUST also respect `userLockedState`.
    await expect(
      admin.transitionDesign({ designId: created.designId, action: "start_implementing", commit: "1112223" }),
    ).rejects.toThrow("FORBIDDEN_AGENT_ACTION");
    // Explicit `force: true` unlocks & advances `start_implementing` + `mark_delivered` + `start_revision` from delivered.
    await admin.transitionDesign({ designId: created.designId, action: "start_implementing", commit: "1112223", force: true });
    const delivered = await admin.transitionDesign({ designId: created.designId, action: "mark_delivered", commit: "4445556", summary: "Shipped", force: true });
    expect((delivered as { state: string }).state).toBe("delivered");
    const revising = await admin.transitionDesign({ designId: created.designId, action: "start_revision", reason: "v2 tweaks" });
    expect((revising as { state: string }).state).toBe("revising");
  });

  it("short-circuits casual chats, runs deterministic Stage 2A without regex fallback, handles manual aiStatus & WorkNode creation, honors lockedFields, and refreshes snapshots", async () => {
    const { env, boards, taxonomy, links, stateBus } = await makeEnv();
    const admin = new AdminService({ env, boards, taxonomy, links, stateBus });
    const createdPool = await admin.mutateProject({
      action: "create",
      name: "管理后台",
      color: "amber",
      repoIds: ["prj_admin"],
    });
    const adminPoolId = createdPool.project!.id;

    const plannerSpy = vi.fn(async () => ({
      shouldRegisterTask: true,
      summaryText: "多文件重构运营配置卡片并补齐接口适配",
      taskCreate: {
        title: "重构运营卡片配置",
        poolId: adminPoolId,
        workType: "requirement" as const,
        priority: "normal" as const,
        summary: "多文件重构运营配置卡片",
        snapshot: {
          goal: "统一卡片配置视图",
          authorityRefs: ["OpenViking:entities/matey-admin.md"],
          completed: ["完成接口适配"],
          nextSteps: ["补单测与实拍"],
        },
      },
      taskUpdates: [],
      designUpdates: [],
    }));

    // 1. Casual chat (no git changes, no linked tasks/designs, no transcript) → skipped at 0 LLM cost.
    const casualReconciler = new StateReconciler({
      boards,
      taxonomy,
      links,
      stateBus,
      env,
      debounceMs: 0,
      probeGit: async () => null,
      planWithLlm: plannerSpy,
    });
    const skipped = await casualReconciler.reconcileWorkspace({ workspaceId: "wks_casual" });
    expect(skipped.skippedReason).toBe("no_engineering_signal");
    expect(skipped.aiStatus).toBe("skipped");
    expect(plannerSpy).not.toHaveBeenCalled();

    // 2. Automatic turn on unbound heavy work (default allowAutoLlm=false) -> 0 LLM, 0 cards, 0 spam tasks (AC-T4).
    const wsMeta: Record<string, unknown> = {};
    const fakePaseo = {
      workspaces: {
        list: async () => ({ entries: [{ id: "wks_heavy", workspaceDirectory: "/tmp/fake-repo", projectId: "prj_admin" }] }),
        ref: () => ({
          setMetadata: async (patch: Record<string, unknown>) => {
            Object.assign(wsMeta, patch);
          },
        }),
      },
      agents: { list: async () => ({ entries: [] }) },
    } as never;

    const heavyReconciler = new StateReconciler({
      boards,
      taxonomy,
      links,
      stateBus,
      env,
      debounceMs: 0,
      probeGit: async () => ({ branch: "feat/cards", headCommit: "9a8b7c6", changedFiles: 4, changedPaths: ["a.ts", "b.ts", "c.ts", "d.ts"], repoName: "matey-admin" }),
      planWithLlm: plannerSpy,
    });
    const defaultAutoReport = await heavyReconciler.reconcileWorkspace({ workspaceId: "wks_heavy", paseo: fakePaseo });
    expect(defaultAutoReport.changedCount).toBe(0);
    expect(defaultAutoReport.aiStatus).toBe("skipped");
    expect(plannerSpy).not.toHaveBeenCalled();
    expect((await boards.read(INBOX_PROJECT_ID)).items).toHaveLength(0);

    // 2b. Explicit opt-in `allowAutoLlm: true` still keeps Kanban clean (0 auto-created cards) while syncing SUMMARY_DIGEST + TASK_STATS.
    const autoReport = await heavyReconciler.reconcileWorkspace({ workspaceId: "wks_heavy", paseo: fakePaseo, allowAutoLlm: true });
    expect(autoReport.changedCount).toBe(0);
    expect(autoReport.aiStatus).toBe("applied");
    expect((await boards.read(INBOX_PROJECT_ID)).items).toHaveLength(0);
    expect(wsMeta[WORKSPACE_META_KEYS.SUMMARY_DIGEST]).toMatchObject({
      text: "多文件重构运营配置卡片并补齐接口适配",
      headCommit: "9a8b7c6",
    });
    expect(wsMeta[WORKSPACE_META_KEYS.TASK_STATS]).toMatchObject({ active: 0, doing: 0, done: 0 });

    // 3. Manual trigger without an available LLM → explicit `aiStatus: "unavailable"` + error, ZERO regex garbage tasks created!
    const noLlmReconciler = new StateReconciler({
      boards,
      taxonomy,
      links,
      stateBus,
      env,
      debounceMs: 0,
      probeGit: async () => null,
    });
    const unavailableReport = await noLlmReconciler.reconcileWorkspace({
      workspaceId: "wks_no_llm",
      trigger: "manual",
    });
    expect(unavailableReport.aiStatus).toBe("unavailable");
    expect(unavailableReport.error).toBeTruthy();
    expect(unavailableReport.changedCount).toBe(0);
    expect((await boards.read(INBOX_PROJECT_ID)).items).toHaveLength(0);

    // 4. Manual trigger with LLM → creates a REAL WorkNode task bound to Space, emits stateBus, and syncs TASK_STATS.
    const manualEvents: string[] = [];
    const offManual = stateBus.subscribe("wks_heavy", e => manualEvents.push(`${e.workspaceId}:${e.reason}`));
    const manualReport = await heavyReconciler.reconcileWorkspace({
      workspaceId: "wks_heavy",
      trigger: "manual",
      paseo: fakePaseo,
    });
    offManual();
    expect(manualReport.aiStatus).toBe("applied");
    expect(manualReport.changedCount).toBe(1);
    expect(manualReport.actions[0]).toMatchObject({
      entity: "task",
      title: "重构运营卡片配置",
      action: "created",
      to: "doing",
      applied: true,
    });
    expect(manualEvents).toContain("wks_heavy:reconciled");
    const createdManualTask = (await boards.read(INBOX_PROJECT_ID)).items.find(i => i.id === manualReport.actions[0]!.id)!;
    expect(createdManualTask).toMatchObject({
      kind: "task",
      status: "doing",
      origin: "auto",
      poolId: adminPoolId,
      lastActor: "reconciler",
      snapshot: {
        goal: "统一卡片配置视图",
        headCommit: "9a8b7c6",
        completed: ["完成接口适配"],
        nextSteps: ["补单测与实拍"],
      },
    });
    expect((await links.snapshotIndex()).tasksBySpace.get("wks_heavy")).toContain(createdManualTask.id);
    expect(wsMeta[WORKSPACE_META_KEYS.TASK_STATS]).toMatchObject({ active: 1, doing: 1, done: 0 });

    // 5. Deterministic Stage 2A (`todo -> doing`) + `lockedFields` protection + snapshot refresh.
    const lockedTask = await boards.write({
      projectId: INBOX_PROJECT_ID,
      requestId: "user-create-lock-001",
      operation: {
        type: "create",
        fields: {
          kind: "task",
          title: "用户手动定名",
          body: "",
          status: "todo",
          priority: "normal",
          pinned: false,
          poolId: adminPoolId,
          repoId: "prj_admin",
          lockedFields: ["title", "poolId"],
        },
      },
    });
    await links.link({ relation: "space_task", fromType: "space", fromId: "wks_locked", toType: "task", toId: lockedTask.itemId });
    const fakePaseoLocked = {
      workspaces: { list: async () => ({ entries: [{ id: "wks_locked", workspaceDirectory: "/tmp/fake-repo", projectId: "prj_admin" }] }) },
      agents: { list: async () => ({ entries: [] }) },
    } as never;

    const refineReconciler = new StateReconciler({
      boards,
      taxonomy,
      links,
      stateBus,
      env,
      debounceMs: 0,
      allowAutoLlm: true,
      probeGit: async () => ({ branch: "feat/cards", headCommit: "fedcba9", changedFiles: 2, changedPaths: ["a.ts", "b.ts"], repoName: "matey-admin" }),
      planWithLlm: async () => ({
        shouldRegisterTask: false,
        taskUpdates: [{
          taskId: lockedTask.itemId,
          title: "AI试图改名",
          poolId: null,
          snapshot: { nextSteps: ["准备发测试"] },
        }],
        designUpdates: [],
      }),
    });
    await refineReconciler.reconcileWorkspace({ workspaceId: "wks_locked", paseo: fakePaseoLocked });
    const afterLock = (await boards.read(INBOX_PROJECT_ID)).items.find(i => i.id === lockedTask.itemId)!;
    // Stage 2A deterministically moved sole unlocked todo task to doing.
    expect(afterLock.status).toBe("doing");
    expect(afterLock.lastAutoTransition).toMatchObject({ from: "todo", to: "doing" });
    // User-locked fields stayed intact while snapshot refreshed.
    expect(afterLock.title).toBe("用户手动定名");
    expect(afterLock.poolId).toBe(adminPoolId);
    expect(afterLock.snapshot?.headCommit).toBe("fedcba9");
    expect(afterLock.snapshot?.nextSteps).toEqual(["准备发测试"]);
  });

  it("never auto-delivers linked or verified-report designs on task completion or reconcileAll (AC-G1 / AC-G4)", async () => {
    const { env, boards, taxonomy, links, stateBus } = await makeEnv();
    const reconciler = new StateReconciler({ boards, taxonomy, links, stateBus, env, debounceMs: 0 });
    const admin = new AdminService({
      env,
      boards,
      taxonomy,
      links,
      stateBus,
      onTaskDone: async id => { await reconciler.onTaskCompleted(id); },
    });

    // Case A: Per AC-G1 / AC-G4, transitioning a linked task to `done` NEVER silently mutates design state or settles open decisions.
    const d1 = await admin.createDesign({
      slug: "auto-deliver",
      title: "Auto Deliver",
      archetype: "ui",
      artboards: [{ id: "home", title: "Home", width: 1440 }],
      bindCurrentSpace: false,
    });
    await admin.mutateDesign({
      op: "add_decision",
      designId: d1.designId,
      id: "d-open01",
      title: "Corner radius",
      options: [{ id: "r12", label: "12px", recommended: true }],
    });
    await admin.transitionDesign({ designId: d1.designId, action: "submit_review" });
    const t1 = await admin.mutateTask({
      action: "create",
      title: "Implement Auto Deliver",
      status: "doing",
      linkDesignIds: [d1.designId],
    });
    await admin.mutateTask({ action: "transition", id: t1.task!.id, status: "done" });

    const wf1 = await canvasStore.readWorkflow(d1.directory, "auto-deliver", d1.key, env);
    expect(wf1.state).toBe("in_review");
    expect(wf1.delivery).toBeUndefined();
    const stillOpen1 = wf1.decisions.find(d => d.id === "d-open01");
    expect(stillOpen1?.status).toBe("open");

    // Case B: Standalone design with passed verify compare report stuck in `in_review` → per AC-G1 / AC-G4,
    // reconcileAll MUST NOT auto-transition to `delivered` or auto-converge open decisions.
    const d2 = await admin.createDesign({
      slug: "verified-stale",
      title: "Verified Stale",
      archetype: "ui",
      artboards: [{ id: "main", title: "Main", width: 1440 }],
      bindCurrentSpace: false,
    });
    await admin.mutateDesign({
      op: "add_decision",
      designId: d2.designId,
      id: "d-open02",
      title: "Header elevation",
      options: [{ id: "flat", label: "Flat", recommended: true }],
    });
    await admin.transitionDesign({ designId: d2.designId, action: "submit_review" });
    await admin.mutateDesign({
      op: "add_report",
      designId: d2.designId,
      title: "Final UI Verification",
      kind: "verify",
      format: "compare",
      compare: {
        verdict: "pass",
        summary: "All viewports matched",
        pairs: [],
        checklist: [{ id: "c1", label: "390px zero overflow", checked: true }],
      },
    });

    const dry = await reconciler.reconcileAll({ dryRun: true });
    expect(dry.actions.some(a => a.id === d2.designId && a.to === "delivered")).toBe(false);
    const stillReview = await canvasStore.readWorkflow(d2.directory, "verified-stale", d2.key, env);
    expect(stillReview.state).toBe("in_review");
    expect(stillReview.decisions.find(d => d.id === "d-open02")?.status).toBe("open");

    const applied = await reconciler.reconcileAll({ dryRun: false });
    expect(applied.actions.some(a => a.id === d2.designId && a.to === "delivered")).toBe(false);
    const afterApplied = await canvasStore.readWorkflow(d2.directory, "verified-stale", d2.key, env);
    expect(afterApplied.state).toBe("in_review");
    expect(afterApplied.delivery).toBeUndefined();
    expect(afterApplied.decisions.find(d => d.id === "d-open02")?.status).toBe("open");
  });

  it("unifies workspace notes from links.json, isolates designs across multi-task Spaces, enforces subagent read-only, and prevents lifecycle Space kill", async () => {
    const { dir, env, boards, taxonomy, links, stateBus } = await makeEnv();
    const admin = new AdminService({ env, boards, taxonomy, links, stateBus });

    // Subagent write attempt must be blocked.
    await expect(admin.mutateTask(
      { action: "create", title: "Subagent leak" },
      { workspaceId: "wks_shared", parentAgentId: "agent_parent", background: false },
    )).rejects.toThrow("FORBIDDEN_AGENT_ACTION");

    // Attach a design to wks_shared, create Task 1 (syncs design), then Task 2 (must NOT steal Task 1's design).
    const design = await admin.createDesign({
      slug: "task1-only",
      title: "Task 1 Design",
      archetype: "diagram",
      artboards: [{ id: "flow", title: "Flow", width: 1440 }],
      workspaceId: "wks_shared",
      bindCurrentSpace: true,
    });
    const t1 = await admin.mutateTask({ action: "create", title: "Task One", status: "doing", bindCurrentSpace: true }, { workspaceId: "wks_shared" });
    const t2 = await admin.mutateTask({ action: "create", title: "Task Two", status: "doing", bindCurrentSpace: true }, { workspaceId: "wks_shared" });

    expect(t1.linkedDesigns).toContain(design.designId);
    expect(t2.linkedDesigns).toEqual([]);

    // LaunchService.notesForWorkspace surfaces BOTH tasks purely from links.json!
    const launchesDir = path.join(dir, "plugin-data", "paseo-project-notes", "launches");
    const launches = new LaunchService(boards, { list: async () => [] } as never, launchesDir, { links });
    const wsNotes = await launches.notesForWorkspace("wks_shared");
    expect(wsNotes.map(n => n.itemId).sort()).toEqual([t1.task!.id, t2.task!.id].sort());

    // TaskLifecycle: completing Task 1 in a per-task workspace that ALSO has active Task 2 via entity_links
    // must archive only Task 1's agent page and MUST NOT archive the shared workspace!
    const launchStore = new LaunchStore(launchesDir);
    await launchStore.upsert({
      launchId: "launch-t1",
      stage: "started",
      workspaceId: "wks_shared",
      agentId: "agent_t1",
      error: null,
      inputHash: "h1",
      itemId: t1.task!.id,
      sourceProjectId: INBOX_PROJECT_ID,
      createdAt: "2026-12-25T09:00:00.000Z",
      archivedAt: null,
    });

    const wsArchiveSpy = vi.fn(async () => ({ archived: true }));
    const agentArchiveSpy = vi.fn(async () => undefined);
    const mockPaseo = {
      workspaces: { ref: () => ({ archive: wsArchiveSpy }) },
      agents: { ref: () => ({ archive: agentArchiveSpy }), list: async () => ({ entries: [] }) },
    } as never;

    const lifecycle = new TaskLifecycle(launches, async () => ({ archiveOnDone: true, restoreOnReopen: true }), {
      boards,
      links,
    });
    await boards.write({
      projectId: INBOX_PROJECT_ID,
      requestId: "finish-t1-001",
      operation: { type: "update", id: t1.task!.id, expectedRevision: t1.task!.revision, fields: { status: "done" } },
    });
    lifecycle.schedule(t1.task!.id, "done", mockPaseo);
    await lifecycle.stop();

    // AC-U4: completing a task never silently archives either the workspace or the active agent.
    expect(wsArchiveSpy).not.toHaveBeenCalled();
    expect(agentArchiveSpy).not.toHaveBeenCalled();

    // Explicit delete still archives only Task 1's agent page without killing the shared workspace.
    lifecycle.scheduleDelete(t1.task!.id, mockPaseo);
    await lifecycle.stop();
    expect(wsArchiveSpy).not.toHaveBeenCalled();
    expect(agentArchiveSpy).toHaveBeenCalledTimes(1);
  });

  it("blocks P0/P1 regressions: never mis-delivers quality-gate/blocked/revising designs, rejects slug traversal, enforces transition locks, and runs onTaskDone even when archiveOnDone is off", async () => {
    const { dir, env, boards, taxonomy, links, stateBus } = await makeEnv();
    const reconciler = new StateReconciler({ boards, taxonomy, links, stateBus, env, debounceMs: 0 });
    const admin = new AdminService({ env, boards, taxonomy, links, stateBus });

    // P0-2: Path traversal rejected by schemas and `designDir`.
    expect(undoReconcileDesignInputSchema.safeParse({ workspaceId: "wks_1", slug: "../escape" }).success).toBe(false);
    expect(reopenDecisionRpc.input.safeParse({ workspaceId: "wks_1", slug: "../escape", decisionId: "d-1234" }).success).toBe(false);
    expect(() => designDir("/tmp/ws", "../escape", "dsn-12345678", env)).toThrow(PathError);

    // P0-1a: Static design quality gate HTML (`r-quality-gate`, kind="verify") must NOT mark `in_review` as `delivered`.
    const gateDesign = await admin.createDesign({
      slug: "gate-only",
      title: "Quality Gate Only",
      archetype: "ui",
      artboards: [{ id: "home", title: "Home", width: 1440 }],
      bindCurrentSpace: false,
    });
    await admin.transitionDesign({ designId: gateDesign.designId, action: "submit_review" });
    await admin.mutateDesign({
      op: "add_report",
      designId: gateDesign.designId,
      id: "r-quality-gate",
      title: "Design Quality Gate",
      kind: "verify",
      format: "html",
      content: "<html><body>Blocked quality gate</body></html>",
    });

    // P0-1b: Blocked compare report must NOT mark `in_review` as `delivered`.
    const blockedDesign = await admin.createDesign({
      slug: "blocked-verify",
      title: "Blocked Compare",
      archetype: "ui",
      artboards: [{ id: "home", title: "Home", width: 1440 }],
      bindCurrentSpace: false,
    });
    await admin.transitionDesign({ designId: blockedDesign.designId, action: "submit_review" });
    await admin.mutateDesign({
      op: "add_report",
      designId: blockedDesign.designId,
      title: "Failed Compare",
      kind: "verify",
      format: "compare",
      compare: { verdict: "blocked", summary: "Overflow on 390px", pairs: [], checklist: [] },
    });

    // P0-1c: Actively `revising` design (whose linked v1 task is `done`) must NOT be reverted back to `delivered`.
    const revDesign = await admin.createDesign({
      slug: "revising-v2",
      title: "Revising V2",
      archetype: "spec",
      artboards: [{ id: "arch", title: "Arch", width: 1440 }],
      bindCurrentSpace: false,
    });
    await admin.transitionDesign({ designId: revDesign.designId, action: "mark_delivered", summary: "v1 shipped" });
    const doneTask = await admin.mutateTask({ action: "create", title: "V1 Ship", status: "done", linkDesignIds: [revDesign.designId] });
    expect(doneTask.task?.status).toBe("done");
    await admin.transitionDesign({ designId: revDesign.designId, action: "start_revision", reason: "v2 changes" });

    const rec = await reconciler.reconcileAll({ dryRun: false });
    expect(rec.actions.filter(a => [gateDesign.designId, blockedDesign.designId, revDesign.designId].includes(a.id))).toEqual([]);
    expect((await canvasStore.readWorkflow(gateDesign.directory, "gate-only", gateDesign.key, env)).state).toBe("in_review");
    expect((await canvasStore.readWorkflow(blockedDesign.directory, "blocked-verify", blockedDesign.key, env)).state).toBe("in_review");
    expect((await canvasStore.readWorkflow(revDesign.directory, "revising-v2", revDesign.key, env)).state).toBe("revising");

    // P1-1: Task status lock enforced on `action: "transition"` as well.
    const lockedTask = await admin.mutateTask({ action: "create", title: "Locked Status Task", status: "doing" });
    await boards.write({
      projectId: INBOX_PROJECT_ID,
      requestId: "lock-status-001",
      operation: { type: "update", id: lockedTask.task!.id, expectedRevision: lockedTask.task!.revision, fields: { lockedFields: ["status"] } },
    });
    await expect(
      admin.mutateTask({ action: "transition", id: lockedTask.task!.id, status: "done" }),
    ).rejects.toThrow("FORBIDDEN_AGENT_ACTION");
    await admin.mutateTask({ action: "transition", id: lockedTask.task!.id, status: "done", force: true });

    // P1-5: `TaskLifecycle` triggers `onTaskDone` even when `archiveOnDone: false`.
    const onTaskDoneSpy = vi.fn(async () => undefined);
    const launchesDir = path.join(dir, "plugin-data", "paseo-project-notes", "launches");
    const launches = new LaunchService(boards, { list: async () => [] } as never, launchesDir, { links });
    const noArchiveLifecycle = new TaskLifecycle(launches, async () => ({ archiveOnDone: false, restoreOnReopen: true }), {
      boards,
      links,
      onTaskDone: onTaskDoneSpy,
    });
    noArchiveLifecycle.schedule(lockedTask.task!.id, "done", {} as never);
    await noArchiveLifecycle.stop();
    expect(onTaskDoneSpy).toHaveBeenCalledWith(lockedTask.task!.id);
  });

  it("blocks baseline-less approved transitions across schema, prompt, applyReconcilePlan, and workflow store; supports 300-char autoSummary; and avoids boards.readAll in notesForWorkspace", async () => {
    const { dir, env, boards, taxonomy, links, stateBus } = await makeEnv();
    const admin = new AdminService({ env, boards, taxonomy, links, stateBus });

    // 1. llmDesignUpdateSchema rejects both `"approved"` and `"delivered"`, allowing only `"implementing"`; autoSummary allows up to 300 chars.
    expect(
      reconcilePlanSchema.safeParse({
        shouldRegisterTask: false,
        taskUpdates: [],
        designUpdates: [{ designId: "dsn-1/spec", targetState: "approved", reason: "User said LGTM" }],
      }).success,
    ).toBe(false);
    expect(
      reconcilePlanSchema.safeParse({
        shouldRegisterTask: false,
        taskUpdates: [],
        designUpdates: [{ designId: "dsn-1/spec", targetState: "delivered", reason: "Merged PR" }],
      }).success,
    ).toBe(false);
    const parsedImplPlan = reconcilePlanSchema.safeParse({
      shouldRegisterTask: false,
      taskUpdates: [{ taskId: "11111111-1111-4111-8111-111111111111", autoSummary: "a".repeat(300) }],
      designUpdates: [{ designId: "dsn-1/spec", targetState: "implementing", reason: "Started coding" }],
    });
    expect(parsedImplPlan.success).toBe(true);
    expect(
      reconcilePlanSchema.safeParse({
        shouldRegisterTask: false,
        taskUpdates: [{ taskId: "11111111-1111-4111-8111-111111111111", autoSummary: "a".repeat(301) }],
        designUpdates: [],
      }).success,
    ).toBe(false);

    // 2. buildReconcilePrompt forbids `"approved"`, `"delivered"`, and auto-`convergeRemainingOpen`, and gates `shouldRegisterTask / taskCreate` strictly on `isManual`.
    const sampleProbe = {
      workspaceId: "wks_prompt",
      agentId: null,
      cwd: "/tmp/repo",
      repoId: "prj_1",
      git: null,
      commitChanged: false,
      excerpts: [],
      linkedTasks: [],
      linkedDesigns: [],
    };
    const autoPrompt = buildReconcilePrompt(sampleProbe, [], false);
    const manualPrompt = buildReconcilePrompt(sampleProbe, [], true);
    expect(autoPrompt).not.toMatch(/to `approved`/);
    expect(autoPrompt).not.toMatch(/to `delivered`/);
    expect(autoPrompt).not.toContain("convergeRemainingOpen=true");
    expect(autoPrompt).toContain("approveDesign");
    expect(autoPrompt).toMatch(/FORBIDDEN/i);
    expect(autoPrompt).toContain("<=300 chars");
    expect(manualPrompt).not.toMatch(/FORBIDDEN/i);
    expect(manualPrompt).toContain("shouldRegisterTask=true");
    expect(manualPrompt).toContain("taskCreate");

    // 3. Direct reconcileDesignWorkflow & applyReconcilePlan both refuse setting a non-approved design to `"approved"`.
    const draftDesign = await admin.createDesign({
      slug: "no-bypass-approve",
      title: "No Bypass Approve",
      archetype: "spec",
      artboards: [{ id: "arch", title: "Arch", width: 1440 }],
      workspaceId: "wks_guard",
      bindCurrentSpace: true,
    });
    await admin.transitionDesign({ designId: draftDesign.designId, action: "submit_review" });

    await expect(
      canvasStore.reconcileDesignWorkflow(
        draftDesign.directory,
        "no-bypass-approve",
        { targetState: "approved", actor: "reconciler", reason: "Skip baseline" },
        "2026-12-25T12:00:00.000Z",
        draftDesign.key,
        env,
      ),
    ).rejects.toThrow(/INVALID_STATE.*approveDesign/);
    expect((await canvasStore.readWorkflow(draftDesign.directory, "no-bypass-approve", draftDesign.key, env)).state).toBe("in_review");

    // 4. applyReconcilePlan rejects unauthorized `"approved"` AND `"delivered"` (+ `convergeRemainingOpen`) targetStates AND preserves 300-char autoSummary on taskUpdates.
    await admin.mutateDesign({
      op: "add_decision",
      designId: draftDesign.designId,
      id: "d-guardopen",
      title: "Keep open on auto plan",
      options: [{ id: "opt1", label: "Opt 1", recommended: true }],
    });
    const longTask = await admin.mutateTask(
      { action: "create", title: "Long Summary Task", status: "doing", bindCurrentSpace: true },
      { workspaceId: "wks_guard" },
    );
    const longSummary = "S".repeat(285);
    const guardedReconciler = new StateReconciler({
      boards,
      taxonomy,
      links,
      stateBus,
      env,
      debounceMs: 0,
      allowAutoLlm: true,
      probeGit: async () => ({ branch: "feat/guard", headCommit: "1234abc", changedFiles: 2, changedPaths: ["a.ts", "b.ts"], repoName: "repo" }),
      planWithLlm: async () => ({
        shouldRegisterTask: false,
        taskUpdates: [{ taskId: longTask.task!.id, autoSummary: longSummary }],
        designUpdates: [
          { designId: draftDesign.designId, targetState: "approved" as never, reason: "Sneaky approve" },
          { designId: draftDesign.designId, targetState: "delivered" as never, convergeRemainingOpen: true, reason: "Sneaky deliver" } as never,
        ],
      }),
    });
    const guardReport = await guardedReconciler.reconcileWorkspace({ workspaceId: "wks_guard" });
    expect(guardReport.actions.some(a => a.entity === "design" && (a.to === "approved" || a.to === "delivered"))).toBe(false);
    const wfAfterPlan = await canvasStore.readWorkflow(draftDesign.directory, "no-bypass-approve", draftDesign.key, env);
    expect(wfAfterPlan.state).toBe("in_review");
    expect(wfAfterPlan.activeBaseline).toBeNull();
    expect(wfAfterPlan.delivery).toBeUndefined();
    expect(wfAfterPlan.decisions.find(d => d.id === "d-guardopen")?.status).toBe("open");

    const updatedLongTask = (await boards.getItem(longTask.task!.id))!.item;
    expect(updatedLongTask.autoSummary).toBe(longSummary);
    expect(updatedLongTask.autoSummary?.length).toBe(285);

    // 5. LaunchService.notesForWorkspace uses indexed `getItemsByIds` (and `getItem` fallback), NEVER `boards.readAll()`.
    const readAllSpy = vi.spyOn(boards, "readAll");
    const getItemsByIdsSpy = vi.spyOn(boards, "getItemsByIds");
    const launchesDir = path.join(dir, "plugin-data", "paseo-project-notes", "launches");
    const launches = new LaunchService(boards, { list: async () => [] } as never, launchesDir, { links });
    const indexedNotes = await launches.notesForWorkspace("wks_guard");
    expect(indexedNotes.map(n => n.itemId)).toEqual([longTask.task!.id]);
    expect(readAllSpy).not.toHaveBeenCalled();
    expect(getItemsByIdsSpy).toHaveBeenCalledTimes(1);

    // Fallback path when a minimal board store only exposes `getItem` (still never calls `readAll`).
    const fallbackReadAll = vi.fn(async () => { throw new Error("readAll must not be called"); });
    const fallbackGetItem = vi.fn(async (id: string) => boards.getItem(id));
    const fallbackLaunches = new LaunchService(
      { readAll: fallbackReadAll, getItem: fallbackGetItem } as unknown as BoardStore,
      { list: async () => [] } as never,
      launchesDir,
      { links },
    );
    const fallbackNotes = await fallbackLaunches.notesForWorkspace("wks_guard");
    expect(fallbackNotes.map(n => n.itemId)).toEqual([longTask.task!.id]);
    expect(fallbackReadAll).not.toHaveBeenCalled();
    expect(fallbackGetItem).toHaveBeenCalledWith(longTask.task!.id);

    // 6. Per AC-G1 / AC-G4, StateReconciler.onTaskCompleted is a zero-side-effect no-op: NEVER calls `boards.readAll()` and NEVER auto-delivers linked designs.
    const peerDesign = await admin.createDesign({
      slug: "indexed-on-complete",
      title: "Indexed On Complete",
      archetype: "spec",
      artboards: [{ id: "arch", title: "Arch", width: 1440 }],
      bindCurrentSpace: false,
    });
    await admin.transitionDesign({ designId: peerDesign.designId, action: "submit_review" });
    const peerTask1 = await admin.mutateTask({
      action: "create",
      title: "Peer Task 1",
      status: "done",
      linkDesignIds: [peerDesign.designId],
    });
    const peerTask2 = await admin.mutateTask({
      action: "create",
      title: "Peer Task 2",
      status: "doing",
      linkDesignIds: [peerDesign.designId],
    });

    readAllSpy.mockClear();
    getItemsByIdsSpy.mockClear();
    const indexedReconciler = new StateReconciler({ boards, taxonomy, links, stateBus, env, debounceMs: 0 });
    const firstActions = await indexedReconciler.onTaskCompleted(peerTask1.task!.id);
    expect(firstActions).toEqual([]);
    expect(readAllSpy).not.toHaveBeenCalled();

    // Even after completing Peer Task 2, onTaskCompleted stays a pure no-op and preserves the design's `in_review` state.
    await admin.mutateTask({ action: "transition", id: peerTask2.task!.id, status: "done" });
    fallbackReadAll.mockClear();
    fallbackGetItem.mockClear();
    const fallbackReconciler = new StateReconciler({
      boards: { readAll: fallbackReadAll, getItem: fallbackGetItem } as unknown as BoardStore,
      taxonomy,
      links,
      stateBus,
      env,
      debounceMs: 0,
    });
    const secondActions = await fallbackReconciler.onTaskCompleted(peerTask2.task!.id);
    expect(secondActions).toEqual([]);
    expect(fallbackReadAll).not.toHaveBeenCalled();
    const peerWorkflow = await canvasStore.readWorkflow(peerDesign.directory, "indexed-on-complete", peerDesign.key, env);
    expect(peerWorkflow.state).toBe("in_review");
  });

  it("collects zero-token deterministic verification signals (deleted tests, added skips, failed tool calls) and blocks auto-done when no code changed and recent execution failed", async () => {
    const execFileAsync = promisify(execFile);
    const { dir, env, boards, taxonomy, links, stateBus } = await makeEnv();
    const repoDir = path.join(dir, "verify-repo");
    await mkdir(path.join(repoDir, "tests"), { recursive: true });
    const runGit = (args: string[]) => execFileAsync("git", args, {
      cwd: repoDir,
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "test@example.com",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "test@example.com",
        GIT_TERMINAL_PROMPT: "0",
      },
    });
    await runGit(["init", "--initial-branch=main"]);
    await writeFile(path.join(repoDir, "tests", "auth.test.ts"), "test('ok', () => expect(1).toBe(1));\n", "utf8");
    await writeFile(path.join(repoDir, "tests", "billing_test.go"), "package billing\nfunc TestPay(t *testing.T) {}\n", "utf8");
    await runGit(["add", "."]);
    await runGit(["commit", "-m", "initial tests"]);

    // Delete one test file and inject `.skip` / `t.Skip` into another
    await rm(path.join(repoDir, "tests", "auth.test.ts"));
    await writeFile(
      path.join(repoDir, "tests", "billing_test.go"),
      "package billing\nfunc TestPay(t *testing.T) {\n  t.Skip(\"flaky\")\n}\n",
      "utf8",
    );
    const signals = await probeGitVerificationSignals(repoDir);
    expect(signals.deletedTestFiles).toContain("tests/auth.test.ts");
    expect(signals.addedTestSkips).toEqual([
      expect.objectContaining({ file: "tests/billing_test.go", line: expect.stringContaining("t.Skip") }),
    ]);

    // Verify prompt includes Deterministic Verification Evidence section
    const promptWithEvidence = buildReconcilePrompt({
      workspaceId: "wks_det",
      agentId: "ag_det",
      cwd: repoDir,
      repoId: "prj_code",
      git: { branch: "main", headCommit: "abc1234", changedFiles: 0, changedPaths: [], repoName: "verify-repo" },
      commitChanged: false,
      deterministicFacts: {
        hasEffectiveCodeChange: false,
        hasNewCommit: false,
        hasGitDiff: false,
        lastToolCallFailed: true,
        lastExecFailed: true,
        lastFailureDetail: "vitest exited with code 1",
        deletedTestFiles: signals.deletedTestFiles,
        addedTestSkips: signals.addedTestSkips,
        expectsCodeChangeLabel: true,
      },
      excerpts: [],
      linkedTasks: [],
      linkedDesigns: [],
    }, []);
    expect(promptWithEvidence).toContain("## Deterministic Verification Evidence");
    expect(promptWithEvidence).toContain("lastToolCallFailed=true");
    expect(promptWithEvidence).toContain("tests/auth.test.ts");
    expect(promptWithEvidence).toContain("t.Skip");

    // Hard guardrail Case 1: explicit `paseo.expects-code-change="true"` + no commit/diff + failed last tool call -> blocks `done`, keeps `doing`
    const codeTask = await boards.write({
      projectId: INBOX_PROJECT_ID,
      requestId: "det-code-task-1",
      operation: {
        type: "create",
        fields: {
          kind: "task",
          title: "Fix payment retry bug",
          body: "",
          status: "doing",
          workType: "bug",
          priority: "high",
          pinned: false,
          repoId: "prj_code",
        },
      },
    });
    await links.link({ relation: "space_task", fromType: "space", fromId: "wks_guard_fail", toType: "task", toId: codeTask.itemId });

    const failingTimelinePaseo = {
      workspaces: {
        list: async () => ({ entries: [{ id: "wks_guard_fail", workspaceDirectory: "/nonexistent/repo", projectId: "prj_code" }] }),
        ref: () => ({ setMetadata: async () => undefined }),
      },
      agents: {
        list: async () => ({
          entries: [{
            agent: {
              id: "ag-fail-1",
              workspaceId: "wks_guard_fail",
              status: "idle",
              labels: { "paseo.expects-code-change": "true" },
              updatedAt: "2026-12-26T05:00:00.000Z",
            },
          }],
        }),
        ref: () => ({
          current: () => ({ status: "idle", labels: { "paseo.expects-code-change": "true" }, metadata: {} }),
          timeline: {
            refetch: async () => ({
              entries: [
                { item: { type: "user_message", text: "Fix the payment retry bug" } },
                { item: { type: "tool_result", name: "run_command", isError: true, exitCode: 1, text: "npm test failed" } },
                { item: { type: "assistant_message", text: "Done! Everything looks fixed and ready to ship to production." } },
              ],
            }),
          },
        }),
      },
    } as never;

    const guardReconciler = new StateReconciler({
      boards,
      taxonomy,
      links,
      stateBus,
      env,
      debounceMs: 0,
      allowAutoLlm: true,
      probeGit: async () => ({ branch: "main", headCommit: "111111111111", changedFiles: 0, changedPaths: [], repoName: "verify-repo" }),
      planWithLlm: async () => ({
        shouldRegisterTask: false,
        taskUpdates: [{
          taskId: codeTask.itemId,
          status: "done",
          autoSummary: "Assistant claimed everything is fixed",
        }],
        designUpdates: [],
      }),
    });

    const guardFailReport = await guardReconciler.reconcileWorkspace({
      workspaceId: "wks_guard_fail",
      agentId: "ag-fail-1",
      paseo: failingTimelinePaseo,
    });
    const afterBlocked = (await boards.read(INBOX_PROJECT_ID)).items.find(i => i.id === codeTask.itemId)!;
    expect(afterBlocked.status).toBe("doing");
    // AC-T1: guardrail block error MUST NOT pollute user-facing autoSummary; block reason stays on action diagnostics.
    expect(afterBlocked.autoSummary).toBeUndefined();
    expect(guardFailReport.actions.some(a => a.id === codeTask.itemId && /未见客观代码变更|no objective code change/i.test(a.reason))).toBe(true);

    // Hard guardrail Case 2: No explicit label, but linked code repo (`repoId`) + non-doc workType -> ALSO blocks `done`
    const repoTask = await boards.write({
      projectId: INBOX_PROJECT_ID,
      requestId: "det-code-task-2",
      operation: {
        type: "create",
        fields: {
          kind: "task",
          title: "Implement webhook signature check",
          body: "",
          status: "doing",
          workType: "requirement",
          priority: "normal",
          pinned: false,
          repoId: "prj_code",
        },
      },
    });
    await links.link({ relation: "space_task", fromType: "space", fromId: "wks_guard_repo", toType: "task", toId: repoTask.itemId });
    const repoFailReconciler = new StateReconciler({
      boards,
      taxonomy,
      links,
      stateBus,
      env,
      debounceMs: 0,
      allowAutoLlm: true,
      probeGit: async () => ({ branch: "main", headCommit: "222222222222", changedFiles: 0, changedPaths: [], repoName: "verify-repo" }),
      probeDeterministicFacts: async () => ({
        hasNewCommit: false,
        hasGitDiff: false,
        lastToolCallFailed: true,
        lastFailureDetail: "tsc failed with 3 errors",
        expectsCodeChangeLabel: null,
      }),
      planWithLlm: async () => ({
        shouldRegisterTask: false,
        taskUpdates: [{ taskId: repoTask.itemId, status: "done", autoSummary: "Claimed complete" }],
        designUpdates: [],
      }),
    });
    const repoBlockedReport = await repoFailReconciler.reconcileWorkspace({ workspaceId: "wks_guard_repo" });
    const afterRepoBlocked = (await boards.read(INBOX_PROJECT_ID)).items.find(i => i.id === repoTask.itemId)!;
    expect(afterRepoBlocked.status).toBe("doing");
    expect(afterRepoBlocked.autoSummary).toBeUndefined();
    expect(repoBlockedReport.actions.some(a => a.id === repoTask.itemId && a.reason.includes("tsc failed with 3 errors"))).toBe(true);

    // Control Case 3: Pure research/docs task (`expectsCodeChangeLabel=false`) with no test regression IS allowed to transition to `done`
    const docTask = await boards.write({
      projectId: INBOX_PROJECT_ID,
      requestId: "det-doc-task-3",
      operation: {
        type: "create",
        fields: {
          kind: "task",
          title: "Architecture RFC research",
          body: "",
          status: "doing",
          workType: "chore",
          priority: "normal",
          pinned: false,
          repoId: "prj_code",
        },
      },
    });
    await links.link({ relation: "space_task", fromType: "space", fromId: "wks_guard_doc", toType: "task", toId: docTask.itemId });
    const docReconciler = new StateReconciler({
      boards,
      taxonomy,
      links,
      stateBus,
      env,
      debounceMs: 0,
      allowAutoLlm: true,
      probeGit: async () => ({ branch: "main", headCommit: "333333333333", changedFiles: 0, changedPaths: [], repoName: "verify-repo" }),
      probeDeterministicFacts: async () => ({
        hasNewCommit: false,
        hasGitDiff: false,
        lastToolCallFailed: true,
        expectsCodeChangeLabel: false,
      }),
      planWithLlm: async () => ({
        shouldRegisterTask: false,
        taskUpdates: [{ taskId: docTask.itemId, status: "done", autoSummary: "Research notes finalized" }],
        designUpdates: [],
      }),
    });
    await docReconciler.reconcileWorkspace({ workspaceId: "wks_guard_doc" });
    const afterDoc = (await boards.read(INBOX_PROJECT_ID)).items.find(i => i.id === docTask.itemId)!;
    expect(afterDoc.status).toBe("done");
  });

  it("blocks verbal-only fake done without tool failure, prevents read_file from washing out test failure, detects staged skips without non-test false positives, reads labels after timeline.refetch, and allows real first-turn commits (P0-5/P1-4/P2)", async () => {
    const execFileAsync = promisify(execFile);
    const { dir, env, boards, taxonomy, links, stateBus } = await makeEnv();
    const repoDir = path.join(dir, "p05-repo");
    await mkdir(path.join(repoDir, "tests"), { recursive: true });
    await mkdir(path.join(repoDir, "docs"), { recursive: true });
    const runGit = (cwd: string, args: string[]) => execFileAsync("git", args, {
      cwd,
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "test@example.com",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "test@example.com",
        GIT_TERMINAL_PROMPT: "0",
      },
    });
    await runGit(repoDir, ["init", "--initial-branch=main"]);
    await writeFile(path.join(repoDir, "docs", "guide.md"), "# Guide\n", "utf8");
    await writeFile(path.join(repoDir, "tests", "staged.spec.ts"), "test('pay', () => expect(1).toBe(1));\n", "utf8");
    await runGit(repoDir, ["add", "."]);
    await runGit(repoDir, ["commit", "-m", "initial"]);

    // 1. P1-4: `.skip` inside a NON-test markdown file + huge non-test diff (>600KB) MUST NOT trigger false positive,
    //    while a STAGED `.skip` inside `tests/staged.spec.ts` MUST be detected!
    await writeFile(path.join(repoDir, "docs", "guide.md"), `${"x".repeat(620_000)}\nit.skip("docs example")\n`, "utf8");
    await writeFile(path.join(repoDir, "tests", "staged.spec.ts"), "it.skip('pay', () => expect(1).toBe(1));\n", "utf8");
    await runGit(repoDir, ["add", "tests/staged.spec.ts"]);
    const stagedSignals = await probeGitVerificationSignals(repoDir);
    expect(stagedSignals.addedTestSkips).toEqual([
      expect.objectContaining({ file: "tests/staged.spec.ts", line: expect.stringContaining("it.skip") }),
    ]);
    expect(stagedSignals.addedTestSkips.some(s => s.file.includes("guide.md"))).toBe(false);

    // Reset repo clean for next checks
    await runGit(repoDir, ["reset", "--hard", "HEAD"]);

    // 2. P0-5a + P2: Verbal-only fake completion (NO commit, NO diff, NO tool failure!) + labels populated ONLY after timeline.refetch()
    const verbalTask = await boards.write({
      projectId: INBOX_PROJECT_ID,
      requestId: "p05-verbal-1",
      operation: {
        type: "create",
        fields: {
          kind: "task",
          title: "Refactor auth token parser",
          body: "",
          status: "doing",
          workType: "requirement",
          priority: "normal",
          pinned: false,
          repoId: "prj_code",
        },
      },
    });
    await links.link({ relation: "space_task", fromType: "space", fromId: "wks_verbal", toType: "task", toId: verbalTask.itemId });

    let timelineFetched = false;
    const postTimelineLabelPaseo = {
      workspaces: {
        list: async () => ({ entries: [{ id: "wks_verbal", workspaceDirectory: repoDir, projectId: "prj_code" }] }),
        ref: () => ({ setMetadata: async () => undefined }),
      },
      agents: {
        list: async () => ({ entries: [] }),
        ref: () => ({
          current: () => (timelineFetched
            ? { status: "idle", labels: { "paseo.expects-code-change": "true" }, metadata: {} }
            : null),
          timeline: {
            refetch: async () => {
              timelineFetched = true;
              return {
                entries: [
                  { item: { type: "user_message", text: "Refactor auth token parser" } },
                  { item: { type: "tool_result", name: "read_file", isError: false, text: "file contents" } },
                  { item: { type: "assistant_message", text: "All done! Refactoring completed successfully." } },
                ],
              };
            },
          },
        }),
      },
    } as never;

    let observedExpectsLabel: boolean | null | undefined;
    const verbalReconciler = new StateReconciler({
      boards,
      taxonomy,
      links,
      stateBus,
      env,
      debounceMs: 0,
      allowAutoLlm: true,
      planWithLlm: async probe => {
        observedExpectsLabel = probe.deterministicFacts?.expectsCodeChangeLabel;
        return {
          shouldRegisterTask: false,
          taskUpdates: [{ taskId: verbalTask.itemId, status: "done", autoSummary: "Refactored parser" }],
          designUpdates: [],
        };
      },
    });
    const verbalReport = await verbalReconciler.reconcileWorkspace({ workspaceId: "wks_verbal", agentId: "ag-verbal", paseo: postTimelineLabelPaseo });
    expect(observedExpectsLabel).toBe(true);
    const afterVerbal = (await boards.read(INBOX_PROJECT_ID)).items.find(i => i.id === verbalTask.itemId)!;
    expect(afterVerbal.status).toBe("doing");
    expect(afterVerbal.autoSummary).toBeUndefined();
    expect(verbalReport.actions.some(a => a.id === verbalTask.itemId && /未见客观代码变更|no objective code change/i.test(a.reason))).toBe(true);

    // 3. P0-5b: Failing test (`run_command` exitCode=1) followed by `read_file` success WITH git diff -> MUST STILL block `done`!
    const washTask = await boards.write({
      projectId: INBOX_PROJECT_ID,
      requestId: "p05-wash-1",
      operation: {
        type: "create",
        fields: {
          kind: "task",
          title: "Fix retry backoff",
          body: "",
          status: "doing",
          workType: "bug",
          priority: "high",
          pinned: false,
          repoId: "prj_code",
        },
      },
    });
    await links.link({ relation: "space_task", fromType: "space", fromId: "wks_wash", toType: "task", toId: washTask.itemId });
    const washPaseo = {
      workspaces: {
        list: async () => ({ entries: [{ id: "wks_wash", workspaceDirectory: repoDir, projectId: "prj_code" }] }),
        ref: () => ({ setMetadata: async () => undefined }),
      },
      agents: {
        list: async () => ({ entries: [] }),
        ref: () => ({
          current: () => ({ status: "idle", labels: { "paseo.expects-code-change": "true" }, metadata: {} }),
          timeline: {
            refetch: async () => ({
              entries: [
                { item: { type: "tool_result", name: "run_command", isError: true, exitCode: 1, text: "FAIL: 2 tests failed" } },
                { item: { type: "tool_result", name: "read_file", isError: false, text: "read retry.ts" } },
                { item: { type: "assistant_message", text: "Fixed retry backoff!" } },
              ],
            }),
          },
        }),
      },
    } as never;

    const washReconciler = new StateReconciler({
      boards,
      taxonomy,
      links,
      stateBus,
      env,
      debounceMs: 0,
      allowAutoLlm: true,
      probeGit: async () => ({ branch: "main", headCommit: "aaaa11112222", changedFiles: 2, changedPaths: ["retry.ts", "retry.test.ts"], repoName: "p05-repo" }),
      planWithLlm: async () => ({
        shouldRegisterTask: false,
        taskUpdates: [{ taskId: washTask.itemId, status: "done", autoSummary: "Fixed retry backoff" }],
        designUpdates: [],
      }),
    });
    const washReport = await washReconciler.reconcileWorkspace({ workspaceId: "wks_wash", agentId: "ag-wash", paseo: washPaseo });
    const afterWash = (await boards.read(INBOX_PROJECT_ID)).items.find(i => i.id === washTask.itemId)!;
    expect(afterWash.status).toBe("doing");
    expect(afterWash.autoSummary).toBeUndefined();
    expect(washReport.actions.some(a => a.id === washTask.itemId && a.reason.includes("FAIL: 2 tests failed"))).toBe(true);

    // 4. P0-5c: Real first-turn commit on a branch off `main` (NO prior LAST_HEAD!) + passing test -> MUST allow `done`!
    const wtDir = path.join(dir, "p05-wt-first-turn");
    await runGit(repoDir, ["worktree", "add", "-b", "notes/first-turn", wtDir, "main"]);
    const firstTurnTask = await boards.write({
      projectId: INBOX_PROJECT_ID,
      requestId: "p05-first-turn-1",
      operation: {
        type: "create",
        fields: {
          kind: "task",
          title: "Add health endpoint",
          body: "",
          status: "doing",
          workType: "requirement",
          priority: "normal",
          pinned: false,
          repoId: "prj_code",
        },
      },
    });
    await links.link({ relation: "space_task", fromType: "space", fromId: "wks_first_turn", toType: "task", toId: firstTurnTask.itemId });
    await writeFile(path.join(wtDir, "health.ts"), "export const health = () => 'ok';\n", "utf8");
    await runGit(wtDir, ["add", "health.ts"]);
    await runGit(wtDir, ["commit", "-m", "feat: add health endpoint"]);

    const firstTurnPaseo = {
      workspaces: {
        list: async () => ({ entries: [{ id: "wks_first_turn", workspaceDirectory: wtDir, projectId: "prj_code" }] }),
        ref: () => ({ setMetadata: async () => undefined }),
      },
      agents: {
        list: async () => ({ entries: [] }),
        ref: () => ({
          current: () => ({ status: "idle", labels: { "paseo.expects-code-change": "true" }, metadata: {} }),
          timeline: {
            refetch: async () => ({
              entries: [
                { item: { type: "tool_result", name: "run_command", isError: false, exitCode: 0, text: "All tests passed" } },
                { item: { type: "assistant_message", text: "Added health endpoint and verified tests pass." } },
              ],
            }),
          },
        }),
      },
    } as never;

    const firstTurnReconciler = new StateReconciler({
      boards,
      taxonomy,
      links,
      stateBus,
      env,
      debounceMs: 0,
      allowAutoLlm: true,
      planWithLlm: async () => ({
        shouldRegisterTask: false,
        taskUpdates: [{ taskId: firstTurnTask.itemId, status: "done", autoSummary: "Added health endpoint" }],
        designUpdates: [],
      }),
    });
    await firstTurnReconciler.reconcileWorkspace({ workspaceId: "wks_first_turn", agentId: "ag-first", paseo: firstTurnPaseo });
    const afterFirstTurn = (await boards.read(INBOX_PROJECT_ID)).items.find(i => i.id === firstTurnTask.itemId)!;
    expect(afterFirstTurn.status).toBe("done");

    // 5. P1-B: Real Paseo projected `ToolCallTimelineItem` (`detail: { type: "shell", exitCode: 1 }` followed by
    //    `detail: { type: "fetch" }`) MUST retain `lastExecFailed=true` and block `done` even with git diff!
    const projectedTask = await boards.write({
      projectId: INBOX_PROJECT_ID,
      requestId: "p1b-projected-1",
      operation: {
        type: "create",
        fields: {
          kind: "task",
          title: "Fix GraphQL resolver",
          body: "",
          status: "doing",
          workType: "bug",
          priority: "high",
          pinned: false,
          repoId: "prj_code",
        },
      },
    });
    await links.link({ relation: "space_task", fromType: "space", fromId: "wks_projected", toType: "task", toId: projectedTask.itemId });
    const projectedPaseo = {
      workspaces: {
        list: async () => ({ entries: [{ id: "wks_projected", workspaceDirectory: repoDir, projectId: "prj_code" }] }),
        ref: () => ({ setMetadata: async () => undefined }),
      },
      agents: {
        list: async () => ({ entries: [] }),
        ref: () => ({
          current: () => ({ status: "idle", labels: { "paseo.expects-code-change": "true" }, metadata: {} }),
          timeline: {
            refetch: async () => ({
              entries: [
                {
                  item: {
                    type: "tool_call",
                    name: "Bash",
                    status: "completed",
                    detail: { type: "shell", command: "npm test", exitCode: 1, output: "AssertionError in resolver.test.ts" },
                  },
                },
                {
                  item: {
                    type: "tool_call",
                    name: "WebFetch",
                    status: "completed",
                    detail: { type: "fetch", url: "https://example.com/docs" },
                  },
                },
                { item: { type: "assistant_message", text: "Done fixing the GraphQL resolver." } },
              ],
            }),
          },
        }),
      },
    } as never;

    const projectedReconciler = new StateReconciler({
      boards,
      taxonomy,
      links,
      stateBus,
      env,
      debounceMs: 0,
      allowAutoLlm: true,
      probeGit: async () => ({ branch: "main", headCommit: "bbbb33334444", changedFiles: 1, changedPaths: ["resolver.ts"], repoName: "p05-repo" }),
      planWithLlm: async () => ({
        shouldRegisterTask: false,
        taskUpdates: [{ taskId: projectedTask.itemId, status: "done", autoSummary: "Fixed GraphQL resolver" }],
        designUpdates: [],
      }),
    });
    const projectedReport = await projectedReconciler.reconcileWorkspace({ workspaceId: "wks_projected", agentId: "ag-projected", paseo: projectedPaseo });
    const afterProjected = (await boards.read(INBOX_PROJECT_ID)).items.find(i => i.id === projectedTask.itemId)!;
    expect(afterProjected.status).toBe("doing");
    expect(afterProjected.autoSummary).toBeUndefined();
    expect(projectedReport.actions.some(a => a.id === projectedTask.itemId && a.reason.includes("AssertionError in resolver.test.ts"))).toBe(true);
  });

  it("strips locked 'priority' in VerificationGuard.stripLockedTaskFields, syncs single-task designs on pool update in PlanApplier, and runs composable ReconcileRule[] pipelines with TASK_TRANSITION_TABLE", async () => {
    const { env, boards, taxonomy, links, stateBus } = await makeEnv();

    // 1. VerificationGuard.stripLockedTaskFields strips "priority" alongside all other LockableTaskField entries.
    const guard = new VerificationGuard();
    const patch: Record<string, unknown> = {
      title: "AI Title",
      poolId: "pool:ai",
      repoId: "prj_ai",
      workType: "bug",
      priority: "high",
      status: "done",
      autoSummary: "kept",
    };
    guard.stripLockedTaskFields(
      {
        id: "00000000-0000-4000-8000-000000000777",
        projectId: INBOX_PROJECT_ID,
        revision: 1,
        kind: "task",
        title: "Locked",
        body: "",
        status: "doing",
        priority: "normal",
        pinned: false,
        createdAt: "2026-12-29T00:00:00.000Z",
        updatedAt: "2026-12-29T00:00:00.000Z",
        deletedAt: null,
        lockedFields: ["priority", "status"],
      },
      patch,
    );
    expect(patch).not.toHaveProperty("priority");
    expect(patch).not.toHaveProperty("status");
    expect(patch).toMatchObject({ title: "AI Title", poolId: "pool:ai", autoSummary: "kept" });

    // 2. PlanApplier triggers syncSingleTaskDesignsToPool when applying a task poolId change.
    const admin = new AdminService({ env, boards, taxonomy, links, stateBus });
    const poolA = (await admin.mutateProject({ action: "create", name: "Pool Source", color: "blue" })).project!;
    const poolB = (await admin.mutateProject({ action: "create", name: "Pool Target", color: "green" })).project!;
    const design = await admin.createDesign({
      slug: "pool-sync-design",
      title: "Pool Sync Design",
      archetype: "spec",
      artboards: [{ id: "main", title: "Main", width: 1440 }],
      bindCurrentSpace: false,
    });
    await links.setDesignProject(design.designId, poolA.id);
    const autoTask = await boards.write({
      projectId: INBOX_PROJECT_ID,
      requestId: "reconcile-pool-sync-task",
      operation: {
        type: "create",
        fields: {
          kind: "task",
          title: "Auto task moving pools",
          body: "",
          status: "doing",
          priority: "normal",
          pinned: false,
          poolId: poolA.id,
          origin: "auto",
        },
      },
    });
    await links.link({ relation: "space_task", fromType: "space", fromId: "wks_pool_sync", toType: "task", toId: autoTask.itemId });
    await links.link({ relation: "design_task", fromType: "design", fromId: design.designId, toType: "task", toId: autoTask.itemId });

    const poolSyncReconciler = new StateReconciler({
      boards,
      taxonomy,
      links,
      stateBus,
      env,
      debounceMs: 0,
      probeGit: async () => null,
      planWithLlm: async () => ({
        shouldRegisterTask: false,
        taskUpdates: [{ taskId: autoTask.itemId, poolId: poolB.id, reason: "Reclassified to Pool Target" }],
        designUpdates: [],
      }),
    });
    const syncReport = await poolSyncReconciler.reconcileWorkspace({ workspaceId: "wks_pool_sync", trigger: "manual" });
    expect(syncReport.changedCount).toBe(1);
    expect((await boards.getItem(autoTask.itemId))?.item.poolId).toBe(poolB.id);
    expect((await links.snapshotIndex()).projectByDesign.get(design.designId)).toBe(poolB.id);
    expect((await readDesignMeta(env))[design.designId]?.poolId).toBeUndefined();

    // 3. ReconcileRule[] pipeline composes stages cleanly and enforces TASK_TRANSITION_TABLE on taskDeliveredCompletionRule.
    expect(createDefaultWorkspaceReconcileRules().map(r => r.id)).toEqual([
      "workspace-active-coding-task",
    ]);
    expect(createDefaultStockReconcileRules().map(r => r.id)).toEqual([
      "task-delivered-completion",
    ]);

    const order: string[] = [];
    const customRules: ReconcileRule<{ tag: string }>[] = [
      {
        id: "stage-1",
        apply(ctx) {
          order.push(`1:${ctx.tag}`);
          return [{ entity: "task", id: "t1", title: "T1", action: "updated", reason: "s1", applied: false }];
        },
      },
      {
        id: "stage-2",
        apply(ctx) {
          order.push(`2:${ctx.tag}`);
          return [{ entity: "design", id: "d1", title: "D1", action: "converged", reason: "s2", applied: false }];
        },
      },
    ];
    const pipelineActions = await runReconcilePipeline(customRules, { tag: "demo" });
    expect(order).toEqual(["1:demo", "2:demo"]);
    expect(pipelineActions.map(a => a.id)).toEqual(["t1", "d1"]);

    // Statechart guard inside taskDeliveredCompletionRule: user-locked status MUST be skipped even when design is delivered!
    const lockedStatusTask = (await boards.write({
      projectId: INBOX_PROJECT_ID,
      requestId: "locked-status-delivered-design",
      operation: {
        type: "create",
        fields: {
          kind: "task",
          title: "User Locked Status Task",
          body: "",
          status: "doing",
          priority: "normal",
          pinned: false,
          lockedFields: ["status"],
        },
      },
    })).board.items.find(i => i.title === "User Locked Status Task")!;
    await links.link({ relation: "design_task", fromType: "design", fromId: design.designId, toType: "task", toId: lockedStatusTask.id });
    const stockCtx: StockReconcileContext = {
      dryRun: true,
      nowIso: "2026-12-29T12:00:00.000Z",
      root: path.join(env.PASEO_HOME!, "designs"),
      env,
      deps: { boards, taxonomy, links, env },
      guard,
      allTasks: [lockedStatusTask],
      taskById: new Map([[lockedStatusTask.id, lockedStatusTask]]),
      activeDesigns: [],
      meta: {},
      linkIndex: await links.snapshotIndex(),
      designStateCache: new Map([
        [design.designId, {
          state: {
            workflow: {
              version: 1,
              state: "delivered",
              updatedAt: "2026-12-29T11:00:00.000Z",
              decisions: [],
              delivery: { commit: "deadbeef", summary: "shipped" },
              history: [],
            },
            reports: [],
          } as never,
          proof: { passed: true, summary: "verified" },
        }],
      ]),
      touchedWorkspaces: new Set(),
      deliveredDesignRefs: new Set(),
    };
    const lockedActions = await taskDeliveredCompletionRule.apply(stockCtx);
    expect(lockedActions).toEqual([]);
    // Retired designDeliveryConvergenceRule is a strict no-op even when invoked directly.
    expect(await designDeliveryConvergenceRule.apply(stockCtx)).toEqual([]);
  });

  it("persists single-track sanitized task_summaries (AC-T1, AC-D1), exposes summaries via pm_get & task-context, and splits pivot subtasks via parentId on manual reconcile (AC-T2, AC-T4)", async () => {
    const { env, pluginData, boards, taxonomy, links, stateBus } = await makeEnv();
    const admin = new AdminService({ env, boards, taxonomy, links, stateBus });

    // 1. Create a task via pm_task with a valid summary -> writes both tasks.auto_summary and task_summaries in one tx.
    const created = await admin.mutateTask(
      {
        action: "create",
        title: "主任务：支付重构",
        status: "doing",
        autoSummary: "完成支付网关契约梳理 (wks_abcdef123456)",
        snapshot: { branch: "feat/pay", headCommit: "aaa1111" },
        bindCurrentSpace: true,
      },
      { workspaceId: "wks_pivot", agentId: "ag_pivot" },
    );
    const parentId = created.task!.id;
    expect(created.task!.autoSummary).toBe("完成支付网关契约梳理 ()");

    // 2. Machine noise update MUST be discarded without overwriting existing tasks.auto_summary or inserting into task_summaries.
    await admin.mutateTask(
      {
        action: "update",
        id: parentId,
        autoSummary: "当前会话已有代码改动（3 个文件），自动推进为进行中",
      },
      { workspaceId: "wks_pivot", agentId: "ag_pivot" },
    );
    expect((await boards.getItem(parentId))?.item.autoSummary).toBe("完成支付网关契约梳理 ()");
    expect(clearMachineNoiseAutoSummary("未见客观代码变更，已拦截自动完成并保持进行中")).toBeUndefined();

    // 3. Second real progress update appends a new chronological entry; identical consecutive summary is idempotently deduplicated.
    await admin.mutateTask(
      {
        action: "update",
        id: parentId,
        autoSummary: "补齐回调验签逻辑并通过 15 个单测",
        snapshot: { branch: "feat/pay", headCommit: "bbb2222" },
      },
      { workspaceId: "wks_pivot", agentId: "ag_pivot" },
    );
    const db = openUnifiedDb(pluginData, env);
    expect(
      appendTaskSummary(db, {
        taskId: parentId,
        summary: "补齐回调验签逻辑并通过 15 个单测",
        workspaceId: "wks_pivot",
        agentId: "ag_pivot",
      }),
    ).toBeNull();

    // 4. pm_get(entity="task") and SpaceContextProjection.loadTaskContext both surface newest-first `summaries[]`.
    const detail = (await admin.get({ entity: "task", id: parentId })) as {
      summaries?: Array<{ summary: string; headCommit?: string | null; source: string }>;
    };
    expect(detail.summaries?.map(s => s.summary)).toEqual([
      "补齐回调验签逻辑并通过 15 个单测",
      "完成支付网关契约梳理 ()",
    ]);
    expect(detail.summaries?.[0]?.headCommit).toBe("bbb2222");

    const ctxProjection = new SpaceContextProjection();
    const taskCtx = await ctxProjection.loadTaskContext({
      itemId: parentId,
      paseo: {},
      boards,
      links,
      launches: { records: async () => ({ records: [] }) },
      taxonomy,
      spaces: { read: async () => ({ version: 1, entries: {}, log: [] }) },
      workspaceTitles: new WorkspaceTitleCache(pluginData),
      env,
    });
    expect(taskCtx.summaries.map(s => s.summary)).toEqual([
      "补齐回调验签逻辑并通过 15 个单测",
      "完成支付网关契约梳理 ()",
    ]);

    // 5. Legacy fallback when task_summaries is empty: returns synthetic `legacy-<8char>` for clean text and `[]` for noise.
    const legacyTask = await boards.write({
      projectId: INBOX_PROJECT_ID,
      requestId: "legacy-summary-task-1",
      operation: {
        type: "create",
        fields: {
          kind: "task",
          title: "Legacy Clean Task",
          body: "",
          status: "done",
          priority: "normal",
          pinned: false,
          autoSummary: "老版本单行摘要",
        },
      },
    });
    const legacySummaries = listTaskSummaries(db, legacyTask.itemId, {
      fallbackAutoSummary: "老版本单行摘要",
      fallbackUpdatedAt: "2026-12-20T00:00:00.000Z",
    });
    expect(legacySummaries).toHaveLength(1);
    expect(legacySummaries[0]).toMatchObject({
      id: `legacy-${legacyTask.itemId.slice(0, 8)}`,
      summary: "老版本单行摘要",
    });
    expect(
      listTaskSummaries(db, legacyTask.itemId, {
        fallbackAutoSummary: "当前会话已有代码改动（2 个文件），自动推进为进行中",
      }),
    ).toEqual([]);

    // 6. Business pivot on manual reconcile (AC-T2): creates focused child subtask with `parentId` without polluting parent!
    const appendSpy = vi.fn(async () => ({ seq: 1 }));
    const pivotPlannerSpy = vi.fn(async () => ({
      shouldRegisterTask: true,
      summaryText: "拆出退款重试子任务",
      taskCreate: {
        title: "子议题：退款异步重试队列",
        parentId,
        workType: "requirement" as const,
        priority: "normal" as const,
        summary: "实现指数退避重试与死信告警",
      },
      taskUpdates: [],
      designUpdates: [],
    }));
    const pivotPaseo = {
      workspaces: {
        list: async () => ({ entries: [{ id: "wks_pivot", workspaceDirectory: "/tmp/pay-repo" }] }),
        ref: () => ({ setMetadata: async () => undefined }),
      },
      agents: {
        list: async () => ({ entries: [{ agent: { id: "ag_pivot", workspaceId: "wks_pivot", metadata: {} } }] }),
        ref: () => ({
          current: () => ({ id: "ag_pivot", metadata: {} }),
          timeline: {
            refetch: async () => ({
              entries: [
                { item: { type: "user_message", text: "顺便问下指数退避公式是什么？" } },
                { item: { type: "assistant_message", text: "指数退避通常是 base * 2^attempt 并加上随机抖动以防止惊群效应。" } },
              ],
            }),
            append: appendSpy,
          },
          setMetadata: async () => undefined,
        }),
      },
    } as never;

    const pivotReconciler = new StateReconciler({
      boards,
      taxonomy,
      links,
      stateBus,
      env,
      debounceMs: 0,
      probeGit: async () => null,
      planWithLlm: pivotPlannerSpy,
    });

    // AC-T4: Automatic Q&A turn runs 0 LLM, 0 DB write, 0 turn-digest cards!
    const qaAuto = await pivotReconciler.reconcileWorkspace({
      workspaceId: "wks_pivot",
      agentId: "ag_pivot",
      turnId: "turn-qa-1",
      trigger: "agent.turn.after",
      paseo: pivotPaseo,
    });
    expect(qaAuto.aiStatus).toBe("skipped");
    expect(qaAuto.changedCount).toBe(0);
    expect(pivotPlannerSpy).not.toHaveBeenCalled();
    expect(appendSpy).not.toHaveBeenCalled();

    // Manual trigger with LLM returning `taskCreate.parentId = parentId` creates child subtask cleanly!
    const manualPivot = await pivotReconciler.reconcileWorkspace({
      workspaceId: "wks_pivot",
      agentId: "ag_pivot",
      trigger: "manual",
      paseo: pivotPaseo,
    });
    expect(manualPivot.aiStatus).toBe("applied");
    expect(manualPivot.changedCount).toBe(1);
    const createdSubId = manualPivot.actions[0]!.id;
    const subTask = (await boards.getItem(createdSubId))!.item;
    expect(subTask).toMatchObject({
      title: "子议题：退款异步重试队列",
      parentId,
      status: "doing",
      autoSummary: "实现指数退避重试与死信告警",
    });
    // Parent task remains completely untouched!
    const parentAfter = (await boards.getItem(parentId))!.item;
    expect(parentAfter.title).toBe("主任务：支付重构");
    expect(parentAfter.autoSummary).toBe("补齐回调验签逻辑并通过 15 个单测");
    // Subtask summary was persisted to `task_summaries` with source="reconciler".
    expect(await boards.listSummaries(createdSubId)).toEqual([
      expect.objectContaining({
        taskId: createdSubId,
        summary: "实现指数退避重试与死信告警",
        source: "reconciler",
      }),
    ]);

    // 7. Existing v2 SQLite database upgrade (AC-D1): opening an already-v2 DB lacking `task_summaries`
    //    idempotently recreates the table & index without losing any existing task rows!
    const rawDb = openUnifiedDb(pluginData, env);
    rawDb.exec("DROP TABLE task_summaries;");
    const taskCountBefore = (rawDb.prepare("SELECT COUNT(*) AS cnt FROM tasks").get() as { cnt: number }).cnt;
    expect(taskCountBefore).toBeGreaterThanOrEqual(3);
    boards.close();
    closeUnifiedDb(pluginData, env);

    const reopenedDb = openUnifiedDb(pluginData, env);
    const tablesAfter = (
      reopenedDb.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'task_summaries'").all() as Array<{ name: string }>
    ).map(r => r.name);
    const indexesAfter = (
      reopenedDb.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_task_summaries_task_created'").all() as Array<{ name: string }>
    ).map(r => r.name);
    const taskCountAfter = (reopenedDb.prepare("SELECT COUNT(*) AS cnt FROM tasks").get() as { cnt: number }).cnt;
    expect(tablesAfter).toEqual(["task_summaries"]);
    expect(indexesAfter).toEqual(["idx_task_summaries_task_created"]);
    expect(taskCountAfter).toBe(taskCountBefore);
    closeUnifiedDb(pluginData, env);
  });

  it("enforces AC-G1/AC-G4 default rules, trailing workspace coalescing, error-branch agent cleanup, prompt item caps, and 100-row task_summaries retention", async () => {
    const { env, pluginData, boards, taxonomy, links, stateBus } = await makeEnv();
    const admin = new AdminService({ env, boards, taxonomy, links, stateBus });

    // 1. AC-G1 / AC-G4: approved designs with open decisions or active doing tasks are NEVER silently mutated to `implementing` or auto-converged.
    const approvedDesign = await admin.createDesign({
      slug: "keep-approved",
      title: "Keep Approved",
      archetype: "ui",
      artboards: [{ id: "main", title: "Main", width: 1440 }],
      workspaceId: "wks_keep_approved",
      bindCurrentSpace: true,
    });
    await canvasStore.approveDesign(
      approvedDesign.directory,
      "keep-approved",
      { requestId: "approve-keep-1", note: "User approved" },
      "2026-12-30T10:00:00.000Z",
      async () => ({ commit: "aabbcc112233" }),
      approvedDesign.key,
      env,
    );
    await admin.mutateDesign({
      op: "add_decision",
      designId: approvedDesign.designId,
      id: "d-stayopen",
      title: "Keep Open",
      options: [{ id: "opt1", label: "Option 1", recommended: true }],
    });
    const doingTask = await admin.mutateTask(
      { action: "create", title: "Implement Approved", status: "doing", linkDesignIds: [approvedDesign.designId], bindCurrentSpace: true },
      { workspaceId: "wks_keep_approved" },
    );

    const acReconciler = new StateReconciler({
      boards,
      taxonomy,
      links,
      stateBus,
      env,
      debounceMs: 0,
      probeGit: async () => ({ branch: "feat/keep", headCommit: "1234abc", changedFiles: 2, changedPaths: ["a.ts", "b.ts"], repoName: "repo" }),
      planWithLlm: async () => null,
    });
    const fakePaseo = {
      workspaces: { list: async () => ({ entries: [{ id: "wks_keep_approved", workspaceDirectory: "/tmp/keep-repo", projectId: "prj_1" }] }) },
      agents: { list: async () => ({ entries: [] }) },
    } as never;
    const wsRes = await acReconciler.reconcileWorkspace({ workspaceId: "wks_keep_approved", paseo: fakePaseo });
    const stockRes = await acReconciler.reconcileAll({ dryRun: false });
    expect(wsRes.actions.filter(a => a.entity === "design")).toEqual([]);
    expect(stockRes.actions.filter(a => a.id === approvedDesign.designId)).toEqual([]);
    const wfAfter = await canvasStore.readWorkflow(approvedDesign.directory, "keep-approved", approvedDesign.key, env);
    expect(wfAfter.state).toBe("approved");
    expect(wfAfter.decisions.find(d => d.id === "d-stayopen")?.status).toBe("open");

    // 2. Trailing coalescing: 5 concurrent reconcileWorkspace calls for one workspace execute only 2 full runs (1 in-flight + 1 coalesced trailing).
    let releaseFirstRun!: () => void;
    let firstRunStarted!: () => void;
    const firstRunStartedPromise = new Promise<void>(resolve => { firstRunStarted = resolve; });
    const firstRunGate = new Promise<void>(resolve => { releaseFirstRun = resolve; });
    const probeTriggers: Array<{ count: number }> = [];
    const llmTriggers: number[] = [];
    const coalescingReconciler = new StateReconciler({
      boards,
      taxonomy,
      links,
      stateBus,
      env,
      debounceMs: 0,
      probeGit: async () => {
        const count = probeTriggers.length + 1;
        probeTriggers.push({ count });
        if (count === 1) {
          firstRunStarted();
          await firstRunGate;
        }
        return { branch: "feat/coalesce", headCommit: `c0ffee${count}`, changedFiles: 2, changedPaths: ["x.ts", "y.ts"], repoName: "repo" };
      },
      planWithLlm: async () => {
        llmTriggers.push(probeTriggers.length);
        return { shouldRegisterTask: false, taskUpdates: [], designUpdates: [] };
      },
    });
    const p1 = coalescingReconciler.reconcileWorkspace({ workspaceId: "wks_keep_approved", paseo: fakePaseo, trigger: "agent.turn.after" });
    await firstRunStartedPromise;
    // Queue 4 more while #1 is in flight (including one manual trigger that must be preserved in the coalesced run).
    const p2 = coalescingReconciler.reconcileWorkspace({ workspaceId: "wks_keep_approved", paseo: fakePaseo, trigger: "agent.turn.after" });
    const p3 = coalescingReconciler.reconcileWorkspace({ workspaceId: "wks_keep_approved", paseo: fakePaseo, trigger: "manual" });
    const p4 = coalescingReconciler.reconcileWorkspace({ workspaceId: "wks_keep_approved", paseo: fakePaseo, trigger: "agent.turn.after" });
    const p5 = coalescingReconciler.reconcileWorkspace({ workspaceId: "wks_keep_approved", paseo: fakePaseo, trigger: "agent.turn.after" });
    releaseFirstRun();
    const [r1, r2, r3, r4, r5] = await Promise.all([p1, p2, p3, p4, p5]);
    expect(probeTriggers).toHaveLength(2);
    expect(llmTriggers).toEqual([2]);
    expect(r1.aiStatus).toBe("skipped");
    // Calls 2..5 shared the single coalesced trailing run (which preserved trigger="manual").
    expect(r2).toBe(r3);
    expect(r3).toBe(r4);
    expect(r4).toBe(r5);
    expect(r2.aiStatus).toBe("applied");

    // 3. LlmPlanner cleans up background agent handle on outcome.status === "error" (no agent leak).
    const cancelSpy = vi.fn(async () => undefined);
    const archiveSpy = vi.fn(async () => undefined);
    const planner = new LlmPlanner({
      boards,
      taxonomy,
      links,
      env,
      resolveAgent: async () => ({ provider: "anthropic", model: "claude-sonnet" }),
      createBackgroundAgent: async () => ({
        waitForFinish: async () => ({ status: "error", error: "provider crashed" }),
        cancel: cancelSpy,
        archive: archiveSpy,
      }),
    });
    const planOutcome = await planner.plan(
      {
        workspaceId: "wks_err",
        cwd: "/tmp/err",
        repoId: null,
        agentId: "ag_1",
        git: { branch: "main", headCommit: "abc1234", changedFiles: 1, changedPaths: ["a.ts"], repoName: "repo" },
        commitChanged: false,
        excerpts: [{ role: "user", text: "Fix bug" }],
        linkedTasks: [],
        linkedDesigns: [],
      },
      [],
      {} as never,
      true,
    );
    expect(planOutcome).toEqual({ status: "failed", error: "provider crashed" });
    expect(cancelSpy).toHaveBeenCalledTimes(1);
    expect(archiveSpy).toHaveBeenCalledTimes(1);

    // 4. buildReconcilePrompt caps pools (<=40), linkedTasks (<=20), linkedDesigns (<=10) with `(+N more)`.
    const manyPools = Array.from({ length: 45 }, (_, i) => ({ id: `pool:${i}`, name: `Pool ${i}`, repoIds: [] }));
    const manyTasks = Array.from({ length: 24 }, (_, i) => ({
      ...doingTask.task!,
      id: `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
      title: `Task #${i}`,
    }));
    const manyDesigns = Array.from({ length: 13 }, (_, i) => ({
      designId: `dsn-${i}/spec`,
      key: `dsn-${i}`,
      slug: "spec",
      dir: `/tmp/dsn-${i}/spec`,
      title: `Design #${i}`,
      workflow: { version: 1 as const, state: "drafting" as const, updatedAt: "2026-12-30T00:00:00.000Z", decisions: [], history: [] },
    }));
    const cappedPrompt = buildReconcilePrompt(
      {
        workspaceId: "wks_cap",
        cwd: "/tmp/cap",
        repoId: null,
        agentId: null,
        git: null,
        commitChanged: false,
        excerpts: [],
        linkedTasks: manyTasks,
        linkedDesigns: manyDesigns as never,
      },
      manyPools,
      true,
    );
    expect(cappedPrompt).toContain("id=pool:39");
    expect(cappedPrompt).not.toContain("id=pool:40");
    expect(cappedPrompt).toContain("- (+5 more)");
    expect(cappedPrompt).toContain('title="Task #19"');
    expect(cappedPrompt).not.toContain('title="Task #20"');
    expect(cappedPrompt).toContain("- (+4 more)");
    expect(cappedPrompt).toContain("designId=dsn-9/spec");
    expect(cappedPrompt).not.toContain("designId=dsn-10/spec");
    expect(cappedPrompt).toContain("- (+3 more)");

    // 5. appendTaskSummary trims rows per task_id to MAX_TASK_SUMMARIES_PER_TASK (100), keeping newest and isolating other tasks.
    const otherTask = await admin.mutateTask({ action: "create", title: "Other Task", status: "doing" });
    const db = openUnifiedDb(pluginData, env);
    appendTaskSummary(db, {
      taskId: otherTask.task!.id,
      summary: "其他任务的进度记录",
      createdAt: "2026-12-01T00:00:00.000Z",
    });
    const baseMs = Date.parse("2026-12-10T00:00:00.000Z");
    for (let i = 1; i <= 115; i += 1) {
      appendTaskSummary(db, {
        taskId: doingTask.task!.id,
        summary: `阶段进度第 ${i} 次迭代验证通过`,
        createdAt: new Date(baseMs + i * 1000).toISOString(),
      });
    }
    const keptRows = db
      .prepare("SELECT summary FROM task_summaries WHERE task_id = ? ORDER BY created_at DESC, rowid DESC")
      .all(doingTask.task!.id) as Array<{ summary: string }>;
    expect(keptRows).toHaveLength(MAX_TASK_SUMMARIES_PER_TASK);
    expect(keptRows[0]?.summary).toBe("阶段进度第 115 次迭代验证通过");
    expect(keptRows.at(-1)?.summary).toBe("阶段进度第 16 次迭代验证通过");
    expect(listTaskSummaries(db, otherTask.task!.id)).toHaveLength(1);
    closeUnifiedDb(pluginData, env);
  });

  it("[Wave 3 P2 #2] mergePendingInput leaves allowAutoLlm undefined when omitted so deps.allowAutoLlm = true is preserved across coalesced runs", async () => {
    const { env, boards, taxonomy, links, stateBus } = await makeEnv();
    const fakePaseo = {
      workspaces: {
        list: async () => ({ entries: [{ id: "wks_merge_llm", workspaceDirectory: "/tmp/merge-repo", projectId: "prj_1" }] }),
        ref: () => ({ setMetadata: async () => undefined }),
      },
      agents: { list: async () => ({ entries: [] }) },
    } as never;

    let releaseFirstRun!: () => void;
    let firstRunStarted!: () => void;
    const firstRunStartedPromise = new Promise<void>(resolve => { firstRunStarted = resolve; });
    const firstRunGate = new Promise<void>(resolve => { releaseFirstRun = resolve; });
    let probeCount = 0;
    const llmRuns: number[] = [];

    const reconciler = new StateReconciler({
      boards,
      taxonomy,
      links,
      stateBus,
      env,
      debounceMs: 0,
      allowAutoLlm: true,
      probeGit: async () => {
        probeCount += 1;
        const current = probeCount;
        if (current === 1) {
          firstRunStarted();
          await firstRunGate;
        }
        return {
          branch: "feat/merge-llm",
          headCommit: `deadbe${current}`,
          changedFiles: 2,
          changedPaths: ["a.ts", "b.ts"],
          repoName: "repo",
        };
      },
      planWithLlm: async () => {
        llmRuns.push(probeCount);
        return { shouldRegisterTask: false, taskUpdates: [], designUpdates: [] };
      },
    });

    // Run 1 starts and blocks; queue 2 pending calls BOTH with `allowAutoLlm: undefined` so `mergePendingInput` runs.
    const p1 = reconciler.reconcileWorkspace({ workspaceId: "wks_merge_llm", paseo: fakePaseo, trigger: "agent.turn.after" });
    await firstRunStartedPromise;
    const p2 = reconciler.reconcileWorkspace({ workspaceId: "wks_merge_llm", paseo: fakePaseo, trigger: "agent.turn.after" });
    const p3 = reconciler.reconcileWorkspace({ workspaceId: "wks_merge_llm", paseo: fakePaseo, trigger: "agent.turn.after" });
    releaseFirstRun();

    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    expect(probeCount).toBe(2);
    expect(llmRuns).toEqual([1, 2]);
    expect(r1.aiStatus).toBe("applied");
    expect(r2).toBe(r3);
    expect(r2.aiStatus).toBe("applied");
  });
});
