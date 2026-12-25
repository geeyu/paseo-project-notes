import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AdminService } from "../server/admin-service";
import { designDir, PathError } from "../server/canvas/paths";
import * as canvasStore from "../server/canvas/store";
import { undoReconcileDesignInputSchema, reopenDecisionRpc } from "../shared/reconcile";
import { LaunchService } from "../server/launch";
import { TaskLifecycle } from "../server/lifecycle";
import { LinkStore } from "../server/links";
import { buildReconcilePrompt, reconcilePlanSchema, StateReconciler } from "../server/reconciler";
import { WorkspaceStateBus } from "../server/state-bus";
import { BoardStore } from "../server/store";
import { TaxonomyStore } from "../server/taxonomy";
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
    expect(rec.workflow.decisions.find(d => d.id === "d-auto02")?.status).toBe("converged");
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

    // 2. Automatic turn on unbound heavy work → keeps Kanban clean (0 auto-created cards), syncs SUMMARY_DIGEST + TASK_STATS to workspace metadata.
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
    const autoReport = await heavyReconciler.reconcileWorkspace({ workspaceId: "wks_heavy", paseo: fakePaseo });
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

  it("converges linked designs to delivered when task completes and reconciles stock stale designs in reconcileAll", async () => {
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

    // Case A: Design linked to a task that transitions to done → auto delivered + open decision converged.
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
    expect(wf1.state).toBe("delivered");
    expect(wf1.stateHistory?.at(-1)?.reason).toContain("Implement Auto Deliver");
    expect(wf1.stateHistory?.at(-1)?.reason).not.toContain("reconciler.");
    expect(wf1.delivery?.summary).toContain("Implement Auto Deliver");
    expect(wf1.delivery?.summary).not.toContain("reconciler.");
    const settled1 = wf1.decisions.find(d => d.id === "d-open01");
    expect(settled1?.status).toBe("converged");
    expect(settled1?.resolutionNote).toContain("Implement Auto Deliver");
    expect(settled1?.resolutionNote).not.toContain("reconciler.");

    // Case B: Standalone design with passed verify compare report stuck in `in_review` → reconcileAll catches and fixes it.
    const d2 = await admin.createDesign({
      slug: "verified-stale",
      title: "Verified Stale",
      archetype: "ui",
      artboards: [{ id: "main", title: "Main", width: 1440 }],
      bindCurrentSpace: false,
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
    expect(dry.actions.some(a => a.id === d2.designId && a.to === "delivered" && !a.applied)).toBe(true);
    const stillReview = await canvasStore.readWorkflow(d2.directory, "verified-stale", d2.key, env);
    expect(stillReview.state).toBe("in_review");

    const applied = await reconciler.reconcileAll({ dryRun: false });
    expect(applied.actions.some(a => a.id === d2.designId && a.to === "delivered" && a.applied)).toBe(true);
    const nowDelivered = await canvasStore.readWorkflow(d2.directory, "verified-stale", d2.key, env);
    expect(nowDelivered.state).toBe("delivered");
    expect(nowDelivered.delivery?.summary).toBe("All viewports matched");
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

    // TaskLifecycle: completing Task 1 in a per-task workspace that ALSO has active Task 2 via links.json
    // must archive only Task 1's agent page and MUST NOT archive the shared workspace!
    await mkdir(launchesDir, { recursive: true });
    await writeFile(path.join(launchesDir, "launch-t1.json"), JSON.stringify({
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
    }));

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

    // 1. llmDesignUpdateSchema rejects `"approved"` and allows `"implementing" | "delivered"`; autoSummary allows up to 300 chars.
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
        taskUpdates: [{ taskId: "11111111-1111-4111-8111-111111111111", autoSummary: "a".repeat(300) }],
        designUpdates: [{ designId: "dsn-1/spec", targetState: "implementing", reason: "Started coding" }],
      }).success,
    ).toBe(true);
    expect(
      reconcilePlanSchema.safeParse({
        shouldRegisterTask: false,
        taskUpdates: [{ taskId: "11111111-1111-4111-8111-111111111111", autoSummary: "a".repeat(301) }],
        designUpdates: [],
      }).success,
    ).toBe(false);

    // 2. buildReconcilePrompt forbids `"approved"` and gates `shouldRegisterTask / taskCreate` strictly on `isManual`.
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

    // 4. applyReconcilePlan rejects unauthorized `"approved"` targetState AND preserves 300-char autoSummary on taskUpdates.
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
      probeGit: async () => ({ branch: "feat/guard", headCommit: "1234abc", changedFiles: 2, changedPaths: ["a.ts", "b.ts"], repoName: "repo" }),
      planWithLlm: async () => ({
        shouldRegisterTask: false,
        taskUpdates: [{ taskId: longTask.task!.id, autoSummary: longSummary }],
        designUpdates: [{ designId: draftDesign.designId, targetState: "approved" as never, reason: "Sneaky approve" }],
      }),
    });
    const guardReport = await guardedReconciler.reconcileWorkspace({ workspaceId: "wks_guard" });
    expect(guardReport.actions.some(a => a.entity === "design" && a.to === "approved")).toBe(false);
    const wfAfterPlan = await canvasStore.readWorkflow(draftDesign.directory, "no-bypass-approve", draftDesign.key, env);
    expect(wfAfterPlan.state).toBe("in_review");
    expect(wfAfterPlan.activeBaseline).toBeNull();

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

    // 6. StateReconciler.onTaskCompleted uses indexed `getItemsByIds` (and `getItem` fallback), NEVER `boards.readAll()`.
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
    // Peer Task 2 is still doing, so design stays in_review — and readAll is never called.
    const blockedActions = await indexedReconciler.onTaskCompleted(peerTask1.task!.id);
    expect(blockedActions).toEqual([]);
    expect(readAllSpy).not.toHaveBeenCalled();
    expect(getItemsByIdsSpy).toHaveBeenCalledTimes(1);
    expect(new Set(getItemsByIdsSpy.mock.calls[0]![0])).toEqual(new Set([peerTask1.task!.id, peerTask2.task!.id]));

    // Complete Peer Task 2 and run via a getItem-only fallback store: delivers design without calling readAll.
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
    const deliveredActions = await fallbackReconciler.onTaskCompleted(peerTask2.task!.id);
    expect(deliveredActions).toHaveLength(1);
    expect(deliveredActions[0]).toMatchObject({ entity: "design", id: peerDesign.designId, to: "delivered" });
    expect(fallbackReadAll).not.toHaveBeenCalled();
    expect(fallbackGetItem).toHaveBeenCalledWith(peerTask1.task!.id);
    expect(fallbackGetItem).toHaveBeenCalledWith(peerTask2.task!.id);
  });
});
