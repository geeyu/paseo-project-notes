import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { AdminService, getAdminSchemaManifest } from "../server/admin-service";
import { keyFromDirectory } from "../server/canvas/paths";
import * as canvasStore from "../server/canvas/store";
import { runCli, type CliDeps } from "../server/cli";
import { LaunchStore } from "../server/launch";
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

  it("supports end-to-end project, ensure_space, task reparenting, in-place & copied idea promotion, decoupled PromptStore, standalone design, and Space sync", async () => {
    // 1. Project lifecycle + in-use guard + ensure_space ergonomics
    const createdProj = await service.mutateProject({ action: "create", name: "Design Platform", color: "green", repoIds: ["prj_repo1"] });
    const projectId = createdProj.project!.id;
    expect(createdProj.project?.repoIds).toEqual(["prj_repo1"]);

    const ensuredSpace = await service.mutateProject({
      action: "ensure_space",
      workspaceId: "wks_ensure_demo",
      name: "Auto Bound Domain",
      color: "violet",
      confidence: "high",
    });
    expect(ensuredSpace.project).toMatchObject({ name: "Auto Bound Domain", color: "violet" });
    expect("status" in ensuredSpace && ensuredSpace.status).toBe("created_and_bound");
    expect(await service.links.spaceProjectOf("wks_ensure_demo")).toBe(ensuredSpace.project!.id);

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
    expect(design.authoringGuide).toContain(design.designId);
    expect(design.authoringGuide).toContain("当前形态创作指南（diagram）");

    // Project cannot be deleted while linked to a design
    await expect(service.mutateProject({ action: "delete", id: projectId })).rejects.toThrow(/PROJECT_IN_USE/);

    // Check placeholder HTML passes cleanly
    const check = await service.checkDesign({ designId: design.designId });
    expect(check.errors).toBe(0);
    expect(check.fixSummary).toEqual([]);
    expect(check.nextStep).toContain("submit_review");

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
    await service.mutateTask({ action: "transition", id: taskId, status: "doing", autoSummary: "API scaffolding ready" });
    await expect(service.mutateTask({ action: "update", id: taskId, title: "Conflict", expectedRevision: 1 })).rejects.toThrow(/CONFLICT_REVISION/);

    // Hierarchical subtasks & pm_task(action="reparent"): set_parent, demote, promote, and cycle guard
    const childRes = await service.mutateTask({
      action: "create",
      title: "Build contract schemas",
      parentId: taskId,
      status: "done",
      bindCurrentSpace: true,
    }, { workspaceId: "wks_live" });
    const siblingRes = await service.mutateTask({
      action: "create",
      title: "Write integration tests",
      projectId,
      bindCurrentSpace: true,
    }, { workspaceId: "wks_live" });
    expect(childRes.task!.parentId).toBe(taskId);
    expect(childRes.task!.poolId).toBe(projectId);

    const demoted = await service.mutateTask({
      action: "reparent",
      id: siblingRes.task!.id,
      mode: "demote",
      targetSiblingId: taskId,
    }, { workspaceId: "wks_live" });
    expect(demoted).toMatchObject({ changed: true, parentId: taskId, previousParentId: null });

    const nested = await service.mutateTask({
      action: "reparent",
      id: siblingRes.task!.id,
      mode: "set_parent",
      parentId: childRes.task!.id,
    }, { workspaceId: "wks_live" });
    expect(nested).toMatchObject({ changed: true, parentId: childRes.task!.id, previousParentId: taskId });

    // Cycle attempt must be refused with VALIDATION_ERROR
    await expect(
      service.mutateTask({ action: "reparent", id: taskId, mode: "set_parent", parentId: siblingRes.task!.id }),
    ).rejects.toThrow(/VALIDATION_ERROR/);

    const promotedBack = await service.mutateTask({
      action: "reparent",
      id: siblingRes.task!.id,
      mode: "promote",
    }, { workspaceId: "wks_live" });
    expect(promotedBack).toMatchObject({ changed: true, parentId: taskId, previousParentId: childRes.task!.id });

    const rootDetail = await service.get({ entity: "task", id: taskId, include: ["links"] }) as {
      ancestors: Array<{ id: string }>;
      children: Array<{ id: string }>;
      rollup: { totalDescendants: number; doneDescendants: number; progressPct: number };
    };
    expect(rootDetail.ancestors).toEqual([]);
    expect(rootDetail.children.map(c => c.id).sort()).toEqual([childRes.task!.id, siblingRes.task!.id].sort());
    expect(rootDetail.rollup).toMatchObject({ totalDescendants: 2, doneDescendants: 1, progressPct: 50 });

    // 4a. Unified Notion WorkNode idea -> task promotion: in-place same UUID transition (inbox -> todo, zero duplication)
    const idea1 = await service.mutateIdeaPrompt({ action: "idea_create", title: "Sync Space designs", body: "Auto link on bind", projectId });
    expect(idea1.idea).toMatchObject({ kind: "task", status: "inbox" });
    const countBeforePromote = (await service.boards.read(INBOX_PROJECT_ID)).items.length;
    const promotedInPlace = await service.mutateIdeaPrompt({
      action: "idea_to_task",
      id: idea1.idea!.id,
      workType: "requirement",
      keepIdea: false,
    });
    expect(promotedInPlace).toMatchObject({
      sourceIdeaId: idea1.idea!.id,
      inPlace: true,
      task: { id: idea1.idea!.id, title: "Sync Space designs", status: "todo", poolId: projectId },
    });
    expect((await service.boards.read(INBOX_PROJECT_ID)).items).toHaveLength(countBeforePromote);
    const remainingIdeas = await service.query({ entity: "ideas" });
    expect((remainingIdeas.items as Array<{ id: string }>).some(i => i.id === idea1.idea!.id)).toBe(false);

    // 4b. Explicit keepIdea=true still duplicates to a new task UUID and records `idea_origin` link
    const ideaKeep = await service.mutateIdeaPrompt({ action: "idea_create", title: "Keep Original Idea", body: "Seed note", projectId });
    const promotedCopy = await service.mutateIdeaPrompt({
      action: "idea_to_task",
      id: ideaKeep.idea!.id,
      workType: "chore",
      keepIdea: true,
    });
    expect(promotedCopy.inPlace).toBe(false);
    expect(promotedCopy.linkCreated).toBe("idea_origin");
    expect(promotedCopy.task!.id).not.toBe(ideaKeep.idea!.id);
    expect((await service.boards.getItem(ideaKeep.idea!.id))?.item.status).toBe("inbox");
    const copyDetail = await service.get({ entity: "task", id: promotedCopy.task!.id, include: ["links"] });
    expect((copyDetail as { links: { originIdeaIds: string[] } }).links.originIdeaIds).toEqual([ideaKeep.idea!.id]);

    // 4c. Idea -> promote to Design (with idea_origin link)
    const idea2 = await service.mutateIdeaPrompt({ action: "idea_create", title: "ER Diagram Idea", body: "Draw entities" });
    const promotedDesign = await service.mutateIdeaPrompt({ action: "idea_to_design", id: idea2.idea!.id, archetype: "diagram", keepIdea: true }, { workspaceId: "wks_live" });
    expect(promotedDesign.design!.archetype).toBe("diagram");

    // 5. Decoupled global PromptStore: stored in prompts.json (never boards.sqlite), unaffected by projectId filter, renders {{vars}}
    const prompt = await service.mutateIdeaPrompt({ action: "prompt_create", title: "Review Checklist", body: "Inspect {{module}} for {{risk}}", tags: ["review"] });
    const promptId = prompt.prompt!.id;
    const storedPrompts = await service.prompts.read();
    expect(storedPrompts.prompts.map(p => p.id)).toEqual([promptId]);
    const boardPrompts = (await service.boards.readAll()).flatMap(b => b.items).filter(i => i.kind === "prompt");
    expect(boardPrompts).toEqual([]);

    const rendered = await service.mutateIdeaPrompt({ action: "prompt_render", id: promptId, vars: { module: "auth" } });
    expect(rendered.rendered).toBe("Inspect auth for {{risk}}");
    expect(rendered.missingVariables).toEqual(["risk"]);
    const queriedPrompts = await service.query({ entity: "prompts", projectId: "unrelated-pool" });
    expect(queriedPrompts.total).toBe(1);

    await service.mutateIdeaPrompt({ action: "prompt_update", id: promptId, pinned: true, body: "Audit {{module}}" });
    expect((await service.prompts.get(promptId))?.pinned).toBe(true);
    await service.mutateIdeaPrompt({ action: "prompt_delete", id: promptId });
    expect((await service.query({ entity: "prompts" })).total).toBe(0);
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
    expect(proj.project!.id).toBeTruthy();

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
    await new LaunchStore(launchesDir).save({
      launchId: "launch-1",
      inputHash: "h-wash-1",
      stage: "started",
      workspaceId: "wks_live",
      itemId: taskId,
      agentId: "ag-1",
      sourceProjectId: INBOX_PROJECT_ID,
      createdAt: "2026-12-29T00:00:00.000Z",
      error: null,
    });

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

  it("avoids double-firing onTaskDone when onTaskTransition is present (with or without paseo), fires onTaskDone when onTaskTransition is absent, and flags missing HTML in design_check", async () => {
    let directDoneCount = 0;
    let transitionCount = 0;
    const svc = new AdminService({
      env,
      loadRepos: async () => [{ id: "prj_repo1", name: "app-repo", path: "/srv/app-repo" }],
      onTaskDone: async () => { directDoneCount += 1; },
      onTaskTransition: () => { transitionCount += 1; },
    });
    let cliDoneCount = 0;
    const cliSvc = new AdminService({
      env,
      boards: svc.boards,
      loadRepos: async () => [{ id: "prj_repo1", name: "app-repo", path: "/srv/app-repo" }],
      onTaskDone: async () => { cliDoneCount += 1; },
    });
    try {
      const created = await svc.mutateTask({ action: "create", title: "Verify single done hook" });
      const fakePaseo = {} as NonNullable<Parameters<typeof svc.mutateTask>[1]>["paseo"];
      await svc.mutateTask({ action: "transition", id: created.task!.id, status: "done" }, { paseo: fakePaseo });
      expect(transitionCount).toBe(1);
      expect(directDoneCount).toBe(0);

      // Even without Paseo, when onTaskTransition is configured it handles completion without double-firing onTaskDone.
      const created2 = await svc.mutateTask({ action: "create", title: "Verify single hook without paseo" });
      await svc.mutateTask({ action: "transition", id: created2.task!.id, status: "done" });
      expect(transitionCount).toBe(2);
      expect(directDoneCount).toBe(0);

      // In CLI / standalone mode (no onTaskTransition), direct onTaskDone fires once.
      const created3 = await cliSvc.mutateTask({ action: "create", title: "Verify CLI done hook" });
      await cliSvc.mutateTask({ action: "transition", id: created3.task!.id, status: "done" });
      expect(cliDoneCount).toBe(1);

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
      expect(checked.fixSummary.some(s => s.rule === "missing-file" && s.level === "error" && s.count === 1)).toBe(true);
      expect(checked.nextStep).toContain("missing-file×1");
    } finally {
      svc.boards.close();
    }
  });
});
