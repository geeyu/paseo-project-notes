import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { AdminService, getAdminSchemaManifest } from "../server/admin-service";
import { keyFromDirectory } from "../server/canvas/paths";
import * as canvasStore from "../server/canvas/store";
import { runCli, type CliDeps } from "../server/cli";
import { BoardStore, defaultStorageRoot, pluginDataRoot } from "../server/store";
import { INBOX_PROJECT_ID } from "../shared/schema";

describe("AdminService & Management API CLI", () => {
  let home: string;
  let prevHome: string | undefined;
  let service: AdminService;
  let env: Record<string, string | undefined>;

  beforeEach(async () => {
    prevHome = process.env.PASEO_HOME;
    home = await mkdtemp(path.join(tmpdir(), "project-notes-admin-"));
    process.env.PASEO_HOME = home;
    env = { ...process.env, PASEO_HOME: home };
    await mkdir(pluginDataRoot(env), { recursive: true });
    service = new AdminService({
      env,
      loadRepos: async () => [{ id: "prj_repo1", name: "app-repo", path: "/srv/app-repo" }],
      loadWorkspaces: async () => [{ workspaceId: "wks_live", projectId: "prj_repo1", name: "live-space", cwd: "/srv/app-repo/wt-1", status: "active" }],
    });
  });

  afterEach(async () => {
    service.boards.close();
    if (prevHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = prevHome;
    await rm(home, { recursive: true, force: true });
  });

  it("emits a deterministic self-describing schema manifest with 12 core tools", () => {
    const a = getAdminSchemaManifest();
    const b = getAdminSchemaManifest();
    expect(a.schemaHash).toBe(b.schemaHash);
    expect(a.schemaHash).toMatch(/^sha256:[a-f0-9]{16}$/);
    expect(a.agentTools.map(t => t.name)).toEqual([
      "pm_overview",
      "pm_query",
      "pm_get",
      "pm_project",
      "pm_task",
      "pm_idea_prompt",
      "pm_link",
      "design_create",
      "design_mutate",
      "design_check",
      "design_transition",
      "design_share",
    ]);
    expect(a.invariants).toContain("agent_cannot_approve_design");
  });

  it("supports end-to-end project, task, idea promotion, global prompt rendering, standalone design, and Space sync", async () => {
    // 1. Project lifecycle + in-use guard
    const createdProj = await service.mutateProject({ action: "create", name: "Design Platform", color: "green", repoIds: ["prj_repo1"] });
    const projectId = createdProj.project!.id;
    expect(createdProj.project?.repoIds).toEqual(["prj_repo1"]);

    // 2. Standalone diagram design without task or repo, attached to current Space
    const design = await service.createDesign({
      slug: "arch-overview",
      title: "Architecture Overview",
      archetype: "diagram",
      projectId,
      taskIds: [],
      bindCurrentSpace: true,
      artboards: [{ id: "overview", title: "System Architecture", width: 1440, layout: "diagram" }],
    }, { workspaceId: "wks_live", agentId: "agent-1" });
    expect(design.key).toMatch(/^dsn-[a-f0-9]{8}$/);
    expect(design.archetype).toBe("diagram");
    expect(design.links.workspaceIds).toEqual(["wks_live"]);

    // Project cannot be deleted while linked to a design
    await expect(service.mutateProject({ action: "delete", id: projectId })).rejects.toThrow(/PROJECT_IN_USE/);

    // Check placeholder HTML passes cleanly
    const check = await service.checkDesign({ designId: design.designId });
    expect(check.errors).toBe(0);

    // Overview immediately shows the design in currentSpace even before any task exists
    const ovBefore = await service.overview({ scope: "context" }, { workspaceId: "wks_live" });
    const currentSpace = ovBefore.currentSpace as { linkedTasks: unknown[]; linkedDesigns: Array<{ designId: string }> };
    expect(currentSpace.linkedTasks).toHaveLength(0);
    expect(currentSpace.linkedDesigns.map(d => d.designId)).toEqual([design.designId]);

    // 3. Create task with bindCurrentSpace=true -> automatically syncs Space design to Task
    const taskRes = await service.mutateTask({
      action: "create",
      title: "Implement new plugin API",
      body: "Full details",
      projectId,
      workType: "requirement",
      bindCurrentSpace: true,
    }, { workspaceId: "wks_live" });
    const taskId = taskRes.task!.id;
    expect(taskRes.linkedDesigns).toEqual([design.designId]);

    // Transition task and verify optimistic concurrency check
    await service.mutateTask({ action: "transition", id: taskId, status: "doing" });
    await expect(service.mutateTask({ action: "update", id: taskId, title: "Conflict", expectedRevision: 1 })).rejects.toThrow(/CONFLICT_REVISION/);

    // 4. Idea -> promote to Task & promote to Design (with idea_origin links)
    const idea1 = await service.mutateIdeaPrompt({ action: "idea_create", title: "Sync Space designs", body: "Auto link on bind", projectId });
    const promotedTask = await service.mutateIdeaPrompt({ action: "idea_to_task", id: idea1.idea!.id, workType: "requirement", keepIdea: false });
    expect(promotedTask.task!.title).toBe("Sync Space designs");
    const taskDetail = await service.get({ entity: "task", id: promotedTask.task!.id, include: ["links"] });
    expect((taskDetail as { links: { originIdeaIds: string[] } }).links.originIdeaIds).toEqual([idea1.idea!.id]);

    const idea2 = await service.mutateIdeaPrompt({ action: "idea_create", title: "ER Diagram Idea", body: "Draw entities" });
    const promotedDesign = await service.mutateIdeaPrompt({ action: "idea_to_design", id: idea2.idea!.id, archetype: "diagram", keepIdea: true }, { workspaceId: "wks_live" });
    expect(promotedDesign.design!.archetype).toBe("diagram");

    // 5. Global prompts are unaffected by projectId filter and render {{vars}}
    const prompt = await service.mutateIdeaPrompt({ action: "prompt_create", title: "Review Checklist", body: "Inspect {{module}} for {{risk}}", tags: ["review"] });
    const rendered = await service.mutateIdeaPrompt({ action: "prompt_render", id: prompt.prompt!.id, vars: { module: "auth" } });
    expect(rendered.rendered).toBe("Inspect auth for {{risk}}");
    expect(rendered.missingVariables).toEqual(["risk"]);
    const queriedPrompts = await service.query({ entity: "prompts", projectId: "unrelated-pool" });
    expect(queriedPrompts.total).toBe(1);
  });

  it("enforces Agent design redlines: cannot overwrite resolved decision and cannot approve baseline", async () => {
    const design = await service.createDesign({
      slug: "guard-test",
      title: "Guard Test",
      archetype: "spec",
      artboards: [{ id: "main", title: "Main", width: 1440 }],
    });

    await service.mutateDesign({
      op: "add_decision",
      designId: design.designId,
      id: "d-1001",
      title: "Pick storage",
      options: [{ id: "opt-a", label: "SQLite", recommended: true }, { id: "opt-b", label: "JSON" }],
    });

    // Human resolves decision via canvas store
    await canvasStore.resolveDecision(
      design.directory,
      design.slug,
      { decisionId: "d-1001", chosenOptionId: "opt-a", resolutionNote: "Confirmed" },
      new Date().toISOString(),
      design.key,
    );

    // Agent trying to overwrite resolved decision must be refused with FORBIDDEN_AGENT_ACTION
    await expect(
      service.mutateDesign({
        op: "add_decision",
        designId: design.designId,
        id: "d-1001",
        title: "Agent tries to overwrite",
        options: [{ id: "opt-b", label: "JSON" }, { id: "opt-c", label: "Other" }],
      }),
    ).rejects.toThrow(/FORBIDDEN_AGENT_ACTION/);

    // Agent can submit_review, archive, unarchive, but cannot pass "approve"
    const submitted = await service.transitionDesign({ designId: design.designId, action: "submit_review" });
    expect((submitted as { state: string }).state).toBe("in_review");
    await expect(
      service.transitionDesign({ designId: design.designId, action: "approve" as never }),
    ).rejects.toThrow();
  });

  it("washes historical note-*, ws-*, launches, unpooled tasks, and standalone duplicates idempotently", async () => {
    const proj = await service.mutateProject({ action: "create", name: "App Pool", color: "blue", repoIds: ["prj_repo1"] });
    const poolId = proj.project!.id;

    // Legacy task missing poolId (only repoId)
    const written = await service.boards.write({
      projectId: INBOX_PROJECT_ID,
      requestId: "seed-task-1",
      operation: {
        type: "create",
        fields: { kind: "task", title: "Legacy Task", body: "", status: "doing", priority: "normal", pinned: false, due: null, tags: [], parentId: null, poolId: null, repoId: "prj_repo1", workType: "requirement" },
      },
    });
    const taskId = written.itemId;

    // Seed legacy note-<taskId>/slug, ws-<hash>/ws-slug, duplicate slug/slug, and launch record
    const designsDir = path.join(pluginDataRoot(env), "designs");
    const wsKey = keyFromDirectory("/srv/app-repo/wt-1");
    const pairs: Array<[string, string]> = [[`note-${taskId}`, "feat-ui"], [wsKey, "ws-diagram"], ["feat-ui", "feat-ui"], ["ws-diagram", "ws-diagram"]];
    for (const [k, s] of pairs) {
      const dir = path.join(designsDir, k, s);
      await mkdir(dir, { recursive: true });
      await writeFile(path.join(dir, "design.json"), JSON.stringify({ version: 1, title: s, artboards: [{ id: "a", title: "A", file: "a.html", width: 1440 }] }));
    }
    const launchesDir = path.join(pluginDataRoot(env), "launches");
    await mkdir(launchesDir, { recursive: true });
    await writeFile(path.join(launchesDir, "launch-1.json"), JSON.stringify({ launchId: "launch-1", workspaceId: "wks_live", itemId: taskId, agentId: "ag-1" }));

    const dry = await service.migrateHistoricalData({ dryRun: true });
    expect(dry.dryRun).toBe(true);
    expect(dry.scannedDesigns).toBe(4);
    expect(dry.tasksPoolBackfilled).toBe(1);
    expect(dry.duplicatesArchived).toHaveLength(2);
    expect(dry.designsLinkedToTasks.length).toBeGreaterThanOrEqual(2);
    expect(dry.designsLinkedToSpaces).toContain(`${wsKey}/ws-diagram -> wks_live`);

    // Apply wash and verify idempotency on second run
    const applied = await service.migrateHistoricalData({ dryRun: false });
    expect(applied.dryRun).toBe(false);
    expect(applied.linksAdded).toBeGreaterThan(0);

    const second = await service.migrateHistoricalData({ dryRun: false });
    expect(second.linksAdded).toBe(0);
    expect(second.tasksPoolBackfilled).toBe(0);
  });

  it("supports new management subcommands through runCli", async () => {
    const out: string[] = [];
    const store = new BoardStore(defaultStorageRoot(env));
    const deps: CliDeps = {
      store,
      loadProjects: async () => [{ id: "prj_repo1", name: "app-repo", path: "/srv/app-repo" }],
      stdout: s => out.push(s),
      readStdin: async () => "",
      cwd: home,
      env,
    };
    try {
      expect(await runCli(["meta", "schema", "--json"], deps)).toBe(0);
      const manifest = JSON.parse(out.join(""));
      expect(manifest.agentTools).toHaveLength(12);

      out.length = 0;
      expect(await runCli(["project", "create", "--name", "CLI Project", "--color", "blue", "--json"], deps)).toBe(0);
      const created = JSON.parse(out.join(""));
      expect(created.project.name).toBe("CLI Project");

      out.length = 0;
      expect(await runCli(["design", "create", "--slug", "cli-flow", "--title", "CLI Flow", "--archetype", "diagram", "--json"], deps)).toBe(0);
      const design = JSON.parse(out.join(""));
      expect(design.key).toMatch(/^dsn-/);

      out.length = 0;
      expect(await runCli(["design", "check", design.designId, "--json"], deps)).toBe(0);
      expect(JSON.parse(out.join("")).errors).toBe(0);
    } finally {
      store.close();
    }
  });

  it("avoids double-firing onTaskDone when onTaskTransition handles Paseo completion and flags missing HTML in design_check", async () => {
    let directDoneCount = 0;
    let transitionCount = 0;
    const svc = new AdminService({
      env,
      loadRepos: async () => [{ id: "prj_repo1", name: "app-repo", path: "/srv/app-repo" }],
      onTaskDone: async () => { directDoneCount += 1; },
      onTaskTransition: () => { transitionCount += 1; },
    });
    try {
      const created = await svc.mutateTask({ action: "create", title: "Verify single done hook" });
      const fakePaseo = {} as NonNullable<Parameters<typeof svc.mutateTask>[1]>["paseo"];
      await svc.mutateTask({ action: "transition", id: created.task!.id, status: "done" }, { paseo: fakePaseo });
      expect(transitionCount).toBe(1);
      expect(directDoneCount).toBe(0);

      // Without Paseo (CLI / standalone MCP), direct onTaskDone still fires once.
      const created2 = await svc.mutateTask({ action: "create", title: "Verify CLI done hook" });
      await svc.mutateTask({ action: "transition", id: created2.task!.id, status: "done" });
      expect(directDoneCount).toBe(1);
      expect(transitionCount).toBe(2);

      // checkDesign reports missing HTML artboards instead of silently returning 0 errors.
      const dsn = await svc.createDesign({
        slug: "missing-page-check",
        title: "Missing Page Check",
        artboards: [{ id: "home", title: "Home", file: "home.html", width: 1280 }],
      });
      const designDirPath = path.join(pluginDataRoot(env), "designs", dsn.key, "missing-page-check");
      await rm(path.join(designDirPath, "home.html"));
      const checked = await svc.checkDesign({ designId: dsn.designId });
      expect(checked.errors).toBeGreaterThanOrEqual(1);
      expect(checked.findings.some(f => f.rule === "missing-file" && f.file === "home.html")).toBe(true);
    } finally {
      svc.boards.close();
    }
  });
});
