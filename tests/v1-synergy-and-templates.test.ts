import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AdminService } from "../server/admin-service";
import {
  BUILTIN_TEMPLATE_SUMMARIES,
  deleteDesignTemplate,
  listDesignTemplates,
  saveDesignAsTemplate,
} from "../server/canvas/template-registry";
import * as canvasStore from "../server/canvas/store";
import { createBlankDesignInLibrary } from "../server/design-library";
import { LinkStore } from "../server/links";
import {
  forkDesignBranchForTask,
  syncResolvedDecisionToLinkedTasks,
} from "../server/services/task-design-synergy";
import { BoardStore } from "../server/store";
import { TaxonomyStore } from "../server/taxonomy";
import { closeUnifiedDb, openUnifiedDb } from "../server/unified-db";

const dirs: string[] = [];

function makeSandbox() {
  const dir = mkdtempSync(path.join(tmpdir(), "pn-v1-synergy-"));
  dirs.push(dir);
  const env = { ...process.env, PASEO_HOME: dir };
  const dataRoot = path.join(dir, "plugin-data", "paseo-project-notes");
  const boardsDir = path.join(dataRoot, "boards");
  const designsRoot = path.join(dataRoot, "designs");
  const boards = new BoardStore(boardsDir);
  const taxonomy = new TaxonomyStore(dataRoot);
  const links = new LinkStore({ env });
  const service = new AdminService({ env, boards, taxonomy, links });
  return { dir, env, dataRoot, designsRoot, boards, taxonomy, links, service };
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    const dbFile = path.join(dir, "plugin-data", "paseo-project-notes", "boards", "boards.sqlite");
    closeUnifiedDb(dbFile);
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("v1.0 Task ↔ Design Synergy", () => {
  it("forks a design branch directly from a subtask by inheriting its parent task's linked design", async () => {
    const { service, links, env, designsRoot, dataRoot } = makeSandbox();
    const parent = await service.mutateTask({ action: "create", title: "重构结算架构", status: "doing" });
    const design = await service.createDesign({
      slug: "checkout-arch",
      title: "结算架构设计",
      templateId: "arch-blueprint",
      taskIds: [parent.task!.id],
    });

    // Subtask created with `forkDesign` omits designId -> inherits parent's linked design automatically!
    const child = await service.mutateTask({
      action: "create",
      parentId: parent.task!.id,
      title: "子任务：优惠券分叉方案",
      status: "todo",
      forkDesign: { branch: "coupon-exp" },
    });

    expect(child.forkedDesign).toBeDefined();
    expect(child.forkedDesign!.designId).toBe(design.designId);
    expect(child.forkedDesign!.branch).toBe("coupon-exp");
    expect(child.linkedDesigns).toContain(design.designId);

    // Direct call works too and reuses existing link idempotently.
    const second = await forkDesignBranchForTask(
      { links, env, dataRoot, designsRoot },
      { taskId: child.task!.id, branch: "coupon-v2" },
      "user",
    );
    expect(second.branch).toBe("coupon-v2");
    expect(second.linkCreated).toBe(false);
  });

  it("syncs human-resolved design decisions to unlocked active tasks while strictly protecting lockedFields & done tasks", async () => {
    const { service, links, boards, env, dataRoot, designsRoot } = makeSandbox();
    const activeTask = await service.mutateTask({ action: "create", title: "执行支付改造", status: "doing" });
    const lockedTask = await service.mutateTask({ action: "create", title: "人工锁定快照任务", status: "doing" });
    const doneTask = await service.mutateTask({ action: "create", title: "已完成历史任务", status: "done" });

    // Lock snapshot field on `lockedTask` (Guardrail 2).
    const db = openUnifiedDb(dataRoot, env);
    db.prepare("UPDATE tasks SET locked_fields_json = ?, snapshot_json = ? WHERE id = ?").run(
      JSON.stringify(["snapshot"]),
      JSON.stringify({ updatedAt: "2027-01-01T00:00:00.000Z", goal: "Human locked goal", completed: ["manual-entry"], source: "user" }),
      lockedTask.task!.id,
    );

    const design = await service.createDesign({
      slug: "decision-sync-spec",
      title: "决策同步规格",
      templateId: "api-contract",
      taskIds: [activeTask.task!.id, lockedTask.task!.id, doneTask.task!.id],
    });
    await service.mutateDesign({
      op: "add_decision",
      designId: design.designId,
      id: "d-store01",
      title: "存储隔离方案",
      blocking: true,
      options: [
        { id: "proj-view", label: "保留分库 + 统一投影", recommended: true },
        { id: "single-tbl", label: "单表合并" },
      ],
    });

    const resolved = await canvasStore.resolveDecision(
      "",
      design.slug,
      { decisionId: "d-store01", chosenOptionId: "proj-view", resolutionNote: "零破坏升级" },
      "2027-01-02T10:00:00.000Z",
      design.key,
      env,
    );

    const syncRes = await syncResolvedDecisionToLinkedTasks(
      { links, env, dataRoot, designsRoot },
      { designKey: design.key, slug: design.slug, designTitle: "决策同步规格", decision: resolved.decision, nowIso: "2027-01-02T10:00:01.000Z" },
    );

    expect(syncRes.syncedCount).toBe(1);
    expect(syncRes.skippedLockedCount).toBe(1);
    expect(syncRes.handoverPrompt).toContain("保留分库 + 统一投影");
    expect(syncRes.tasks.find(t => t.taskId === activeTask.task!.id)?.status).toBe("synced");
    expect(syncRes.tasks.find(t => t.taskId === lockedTask.task!.id)?.status).toBe("skipped_locked");
    expect(syncRes.tasks.find(t => t.taskId === doneTask.task!.id)?.status).toBe("skipped_done");

    const updatedActive = (await boards.getItem(activeTask.task!.id))!.item;
    expect(updatedActive.snapshot?.completed?.some(line => line.includes("[决策:d-store01]") && line.includes("保留分库 + 统一投影"))).toBe(true);

    // Guardrail 2 verification: locked task snapshot MUST remain untouched!
    const unchangedLocked = (await boards.getItem(lockedTask.task!.id))!.item;
    expect(unchangedLocked.snapshot?.goal).toBe("Human locked goal");
    expect(unchangedLocked.snapshot?.completed).toEqual(["manual-entry"]);

    // Idempotent re-sync replaces entry instead of duplicating.
    await syncResolvedDecisionToLinkedTasks(
      { links, env, dataRoot, designsRoot },
      { designKey: design.key, slug: design.slug, designTitle: "决策同步规格", decision: resolved.decision, nowIso: "2027-01-02T10:05:00.000Z" },
    );
    const afterResync = (await boards.getItem(activeTask.task!.id))!.item;
    expect(afterResync.snapshot?.completed?.filter(line => line.includes("[决策:d-store01]"))).toHaveLength(1);
  });
});

describe("v1.0 Pluggable Design Template Registry", () => {
  it("scaffolds every built-in template and passes design_check with 0 errors", async () => {
    const { service, links, env, designsRoot } = makeSandbox();
    const listed = await listDesignTemplates({ env });
    expect(listed.templates.map(t => t.id)).toEqual(BUILTIN_TEMPLATE_SUMMARIES.map(t => t.id));

    for (const tpl of BUILTIN_TEMPLATE_SUMMARIES) {
      const created = await service.createDesign({
        slug: `from-${tpl.id}`,
        title: `演示：${tpl.name}`,
        templateId: tpl.id,
        description: "v1.0 模板一键出稿校验",
      });
      const check = await service.checkDesign({ designId: created.designId });
      expect(check.errors, `Template "${tpl.id}" failed design_check: ${JSON.stringify(check.findings)}`).toBe(0);

      // Also verify zero-AI manual blank creation with `templateId` passes `design_check` with 0 errors!
      const manual = await createBlankDesignInLibrary(
        { title: `手动 ${tpl.name}`, templateId: tpl.id, archetype: tpl.archetype },
        { links, env, root: designsRoot },
      );
      const manualCheck = await service.checkDesign({ designId: `${manual.key}/${manual.slug}` });
      expect(manualCheck.errors, `Manual template "${tpl.id}" failed design_check: ${JSON.stringify(manualCheck.findings)}`).toBe(0);
    }
  });

  it("saves an existing design as a local template, scaffolds with HTML-escaped variables, and rejects symlink/builtin abuse", async () => {
    const { service, env, dataRoot, designsRoot } = makeSandbox();
    const src = await service.createDesign({
      slug: "team-base",
      title: "{{title}}",
      templateId: "api-contract",
      description: "{{description}}",
    });

    const saved = await saveDesignAsTemplate({
      designKey: src.key,
      designSlug: src.slug,
      templateId: "team-api-v1",
      name: "团队 API 模板",
      description: "沉淀后的标准接口契约模板",
      category: "api",
      tags: ["team", "api"],
      env,
      dataRoot,
      designsRoot,
    });
    expect(saved.source).toBe("local");

    const listed = await listDesignTemplates({ env, dataRoot });
    expect(listed.templates.some(t => t.id === "team-api-v1" && t.source === "local")).toBe(true);

    // Scaffold from the saved local template with special HTML characters -> must escape cleanly and pass design_check.
    const derived = await service.createDesign({
      slug: "new-billing-api",
      title: "计费 <API> 规格",
      templateId: "team-api-v1",
      description: "含 <script> 转义检查",
    });
    const check = await service.checkDesign({ designId: derived.designId });
    expect(check.errors).toBe(0);

    // Security & builtin guards
    await expect(
      saveDesignAsTemplate({
        designKey: src.key,
        designSlug: src.slug,
        templateId: "arch-blueprint",
        name: "Overwrite Builtin",
        env,
        dataRoot,
        designsRoot,
      }),
    ).rejects.toThrow(/Cannot overwrite built-in/);
    await expect(deleteDesignTemplate({ templateId: "arch-blueprint", env, dataRoot })).rejects.toThrow(/cannot be deleted/);

    // Symlink escape inside templates directory must be skipped safely.
    const outsideDir = mkdtempSync(path.join(tmpdir(), "pn-outside-tpl-"));
    dirs.push(outsideDir);
    await mkdir(path.join(dataRoot, "templates"), { recursive: true });
    symlinkSync(outsideDir, path.join(dataRoot, "templates", "evil-link"));
    const afterLink = await listDesignTemplates({ env, dataRoot });
    expect(afterLink.templates.some(t => t.id === "evil-link")).toBe(false);

    // P0-3 Red-Team regression: symlinked `template.json` inside a real local template dir must be
    // rejected WITHOUT leaking target file contents into `warnings[]`.
    const secretFile = path.join(outsideDir, "secret-token.txt");
    writeFileSync(secretFile, "SUPER_SECRET_LEAK_TOKEN_987654", "utf8");
    const evilFileTplDir = path.join(dataRoot, "templates", "evil-file-link");
    await mkdir(evilFileTplDir, { recursive: true });
    symlinkSync(secretFile, path.join(evilFileTplDir, "template.json"));
    const afterFileLink = await listDesignTemplates({ env, dataRoot });
    expect(afterFileLink.templates.some(t => t.id === "evil-file-link")).toBe(false);
    expect(afterFileLink.warnings.join("\n")).not.toContain("SUPER_SECRET_LEAK_TOKEN_987654");

    // P1-7 Red-Team regression: concurrent saveDesignAsTemplate calls serialize cleanly & createBlank returns real artboards.
    const [s1, s2] = await Promise.all([
      saveDesignAsTemplate({ designKey: src.key, designSlug: src.slug, templateId: "race-tpl", name: "Race A", env, dataRoot, designsRoot }),
      saveDesignAsTemplate({ designKey: src.key, designSlug: src.slug, templateId: "race-tpl", name: "Race B", env, dataRoot, designsRoot }),
    ]);
    expect(s1.id).toBe("race-tpl");
    expect(s2.id).toBe("race-tpl");
    const manualCreated = await createBlankDesignInLibrary(
      { title: "架构模板直开", templateId: "arch-blueprint", archetype: "diagram" },
      { env, root: designsRoot },
    );
    expect(manualCreated.initialArtboardId).toBe("arch-overview");
    expect(manualCreated.artboards?.[0]?.id).toBe("arch-overview");

    const deleted = await deleteDesignTemplate({ templateId: "team-api-v1", env, dataRoot });
    expect(deleted).toBe(true);
    expect((await listDesignTemplates({ env, dataRoot })).templates.some(t => t.id === "team-api-v1")).toBe(false);
  });

  it("Red-Team regressions: P0-1 board token bump + no CONFLICT_REVISION, P0-2 bare slug fork, P1-1 prevalidation, P1-2 preserve 6 human entries", async () => {
    const { service, links, boards, env, dataRoot, designsRoot } = makeSandbox();
    const task = await service.mutateTask({ action: "create", title: "缓存一致性验收任务", status: "doing" });
    const fullTask = await service.mutateTask({ action: "create", title: "已满6条人工记录任务", status: "doing" });

    // Seed 6 human completed items on `fullTask`.
    const db = openUnifiedDb(dataRoot, env);
    const sixHuman = ["人类项1", "人类项2", "人类项3", "人类项4", "人类项5", "人类项6"];
    db.prepare("UPDATE tasks SET snapshot_json = ? WHERE id = ?").run(
      JSON.stringify({ updatedAt: "2027-01-01T00:00:00.000Z", completed: sixHuman, source: "user" }),
      fullTask.task!.id,
    );

    const design = await service.createDesign({
      slug: "bare-slug-test",
      title: "裸 Slug 与缓存测试",
      templateId: "api-contract",
      taskIds: [task.task!.id, fullTask.task!.id],
    });

    // P0-2: Forking by bare slug MUST resolve `design_key` without crashing!
    const bareFork = await forkDesignBranchForTask(
      { links, env, dataRoot, designsRoot },
      { taskId: task.task!.id, designId: "bare-slug-test", branch: "bare-branch" },
      "user",
    );
    expect(bareFork.designId).toBe(design.designId);
    expect(bareFork.branch).toBe("bare-branch");

    // P1-1: Invalid forkDesign MUST fail BEFORE creating an orphan task!
    const countBefore = (db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE deleted_at IS NULL").get() as { n: number }).n;
    await expect(
      service.mutateTask({
        action: "create",
        title: "绝不能遗留的孤儿任务",
        forkDesign: { designId: "dsn-00000000/does-not-exist", branch: "bad" },
      }),
    ).rejects.toThrow(/does not exist|not found/i);
    const countAfter = (db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE deleted_at IS NULL").get() as { n: number }).n;
    expect(countAfter).toBe(countBefore);

    // P0-1 & P1-2: Decision sync must bump `boards.token` + `boards.revision` AND preserve all 6 human items!
    const headersBefore = await boards.readBoardOverviewHeaders();
    const tokenBefore = headersBefore.eligible.find(h => h.projectId === task.task!.projectId)?.token;

    await service.mutateDesign({
      op: "add_decision",
      designId: design.designId,
      id: "d-cache01",
      title: "缓存刷新策略",
      blocking: true,
      options: [{ id: "bump", label: "事务内刷新 boards.token", recommended: true }],
    });
    const resolved = await canvasStore.resolveDecision(
      "",
      design.slug,
      { decisionId: "d-cache01", chosenOptionId: "bump" },
      "2027-01-02T11:00:00.000Z",
      design.key,
      env,
    );
    const syncRes = await syncResolvedDecisionToLinkedTasks(
      { links, env, dataRoot, designsRoot },
      { designKey: design.key, slug: design.slug, designTitle: "裸 Slug 与缓存测试", decision: resolved.decision, nowIso: "2027-01-02T11:00:01.000Z" },
    );
    expect(syncRes.syncedCount).toBe(1);
    expect(syncRes.tasks.find(t => t.taskId === fullTask.task!.id)?.status).toBe("skipped_full");

    // Verify all 6 human entries on `fullTask` are 100% preserved untouched.
    const fullAfter = (await boards.getItem(fullTask.task!.id))!.item;
    expect(fullAfter.snapshot?.completed).toEqual(sixHuman);

    // Verify `boards.token` changed AND BoardStore.read() serves the fresh revision so next write has ZERO CONFLICT_REVISION!
    const headersAfter = await boards.readBoardOverviewHeaders();
    const tokenAfter = headersAfter.eligible.find(h => h.projectId === task.task!.projectId)?.token;
    expect(tokenAfter).not.toBe(tokenBefore);

    const freshBoard = await boards.read(task.task!.projectId);
    const freshTask = freshBoard.items.find(i => i.id === task.task!.id)!;
    expect(freshTask.revision).toBe(task.task!.revision + 1);
    expect(freshTask.snapshot?.completed?.some(l => l.includes("[决策:d-cache01]"))).toBe(true);

    // Follow-up edit using the board snapshot's revision must succeed cleanly without CONFLICT_REVISION.
    const edited = await service.mutateTask({
      action: "update",
      id: freshTask.id,
      expectedRevision: freshTask.revision,
      title: "缓存一致性验收任务（后续编辑成功）",
    });
    expect(edited.task?.title).toBe("缓存一致性验收任务（后续编辑成功）");

    // R2-P1-1: Agent attempting to create task + fork approved design MUST fail with FORBIDDEN_AGENT_ACTION & leave 0 orphan tasks.
    const lockedDesign = await service.createDesign({
      slug: "approved-guard-test",
      title: "已定版防 Agent 派生测试",
      description: "x".repeat(420),
      templateId: "api-contract",
    });
    // R2-P2-3: Saving a design whose manifest.description exceeds 300 chars truncates cleanly without ZodError.
    const longDescTpl = await saveDesignAsTemplate({
      designKey: lockedDesign.key,
      designSlug: lockedDesign.slug,
      templateId: "long-desc-tpl",
      name: "超长描述模板",
      env,
      dataRoot,
      designsRoot,
    });
    expect(longDescTpl.description.length).toBeLessThanOrEqual(300);

    // Mark design approved (valid schema with activeBaseline + userLockedState) and verify Agent forkDesign fails pre-validation cleanly.
    const wfPath = path.join(designsRoot, lockedDesign.key, lockedDesign.slug, "workflow.json");
    writeFileSync(
      wfPath,
      JSON.stringify({
        version: 1,
        state: "approved",
        userLockedState: true,
        activeBaseline: "v1.0",
        decisions: [],
        changes: [],
        baselines: [{ version: "v1.0", approvedAt: "2027-01-02T12:00:00.000Z", commit: "snap-v1" }],
        updatedAt: "2027-01-02T12:00:00.000Z",
      }),
      "utf8",
    );
    const beforeApprovedAttempt = (db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE deleted_at IS NULL").get() as { n: number }).n;
    await expect(
      service.mutateTask(
        { action: "create", title: "Agent越权孤儿任务", forkDesign: { designId: lockedDesign.designId, branch: "illegal" } },
        { agentId: "ag-redteam" },
      ),
    ).rejects.toThrow(/FORBIDDEN_AGENT_ACTION/);
    const afterApprovedAttempt = (db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE deleted_at IS NULL").get() as { n: number }).n;
    expect(afterApprovedAttempt).toBe(beforeApprovedAttempt);

    // R2-P1-2: forkDesignBranchForTask WITHOUT `deps.links` inserts a non-null deterministic `entity_links.id` & bumps `links_revision`.
    const unlinkedTask = await service.mutateTask({ action: "create", title: "无 LinkStore 注入分叉任务", status: "todo" });
    const revBefore = (db.prepare("SELECT value FROM schema_meta WHERE key = 'links_revision'").get() as { value?: string } | undefined)?.value;
    const noLinksFork = await forkDesignBranchForTask(
      { env, dataRoot, designsRoot },
      { taskId: unlinkedTask.task!.id, designId: design.designId, branch: "fallback-sql" },
      "user",
    );
    expect(noLinksFork.linkCreated).toBe(true);
    const edgeRow = db
      .prepare("SELECT id FROM entity_links WHERE relation = 'design_task' AND from_id = ? AND to_id = ?")
      .get(design.designId, unlinkedTask.task!.id) as { id: string | null } | undefined;
    expect(edgeRow?.id).toBe(`design_task:${design.designId}->${unlinkedTask.task!.id}`);
    const revAfter = (db.prepare("SELECT value FROM schema_meta WHERE key = 'links_revision'").get() as { value?: string } | undefined)?.value;
    expect(revAfter).not.toBe(revBefore);
  });
});
