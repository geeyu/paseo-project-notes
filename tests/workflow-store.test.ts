import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import sharp from "sharp";
import { afterEach, describe, expect, it } from "vitest";
import type { Manifest } from "../shared/canvas/design";
import { deleteDesign as deleteDesignRpc } from "../shared/canvas/rpc";
import { designRef } from "../shared/links";
import { createAdminTools } from "../server/admin-tools";
import { registerHandlers } from "../server/canvas/handlers";
import { designDir, designRoot } from "../server/canvas/paths";
import { saveArtboardContent } from "../server/canvas/page-ops";
import * as store from "../server/canvas/store";
import { createDesignTools } from "../server/canvas/tools";
import {
  approveDesign,
  discardRevision,
  enterRevisingIfApproved,
  readWorkflow,
  reconcileDesignWorkflow,
  recordRevisionChange,
  startRevision,
  submitReview,
  transitionAfterCommentsSent,
  undoLastReconcile,
  withDesignDirLock,
} from "../server/canvas/workflow-store";
import {
  readDesignMeta,
  setLibraryDesignState,
  updateDesignMeta,
} from "../server/design-library/meta";
import { LinkStore } from "../server/links";
import { WorkspaceStateBus, type WorkspaceStateEvent } from "../server/state-bus";
import { BoardStore } from "../server/store";
import { closeUnifiedDb, openUnifiedDb } from "../server/unified-db";

const PAGE = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>首页</title></head><body><main data-dc-id="main"><h1 data-dc-id="title">首页标题</h1></main></body></html>`;

const cleanupDirs: string[] = [];
const openedDbRoots: string[] = [];

afterEach(async () => {
  for (const root of openedDbRoots.splice(0)) {
    closeUnifiedDb(root);
  }
  for (const dir of cleanupDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

async function setupIsolatedEnv(prefix = "pn-wf-store-") {
  const home = await mkdtemp(path.join(tmpdir(), prefix));
  cleanupDirs.push(home);
  const dataRoot = path.join(home, "plugin-data", "paseo-project-notes");
  openedDbRoots.push(dataRoot);
  const env: Record<string, string | undefined> = { ...process.env, PASEO_HOME: home };
  return { home, dataRoot, env };
}

async function seedDesign(
  root: string,
  slug: string,
  designKey: string,
  env: Record<string, string | undefined>,
): Promise<string> {
  const manifest: Manifest = {
    version: 1,
    title: "Wave 2 Statechart Design",
    kind: "prototype",
    artboards: [{ id: "home", title: "首页", file: "home.html", width: 1440 }],
  };
  const base = designRoot(root, designKey, env);
  const dir = designDir(root, slug, designKey, env);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(base, "canvas.json"), JSON.stringify({ version: 1 }));
  await writeFile(path.join(dir, "design.json"), JSON.stringify(manifest));
  await writeFile(path.join(dir, "home.html"), PAGE);
  return dir;
}

describe("workflow-store statechart unification, stateHistory audit & workflow.json SSOT", () => {
  it("routes all 9 workflow transitions + setLibraryDesignState through DESIGN_TRANSITION_TABLE, appends stateHistory, and keeps workflow.json as sole state SSOT without SQLite dual-write", async () => {
    const { home, dataRoot, env } = await setupIsolatedEnv();
    const key = "dsn-audit01";
    const slug = "checkout";
    const root = `pn:key:${key}`;
    await seedDesign(root, slug, key, env);

    // Seed an existing design_records row in SQLite to verify transitions never dual-write `workflow_state`.
    await updateDesignMeta(key, slug, { archived: false }, env);

    const expectWorkflowSsot = async (expected: string) => {
      const wfOnDisk = await readWorkflow(root, slug, key, env);
      expect(wfOnDisk.state).toBe(expected);
      const meta = await readDesignMeta(env);
      expect((meta[`${key}/${slug}`] as { workflowState?: string } | undefined)?.workflowState).toBeUndefined();
      const db = openUnifiedDb(dataRoot, env);
      const cols = (db.prepare("PRAGMA table_info(design_records)").all() as Array<{ name: string }>).map(c => c.name);
      expect(cols).not.toContain("workflow_state");
      expect(cols).not.toContain("pool_id");
      expect(cols).not.toContain("note_id");
    };

    // 1. submitReview: drafting -> in_review
    const wf1 = await submitReview(root, slug, "2026-12-29T01:00:00.000Z", key, env);
    expect(wf1.state).toBe("in_review");
    expect(wf1.stateHistory?.at(-1)).toMatchObject({ from: "drafting", to: "in_review" });
    await expectWorkflowSsot("in_review");

    // 2. transitionAfterCommentsSent (in_review -> drafting)
    await transitionAfterCommentsSent(root, slug, key, env);
    const wf2 = await readWorkflow(root, slug, key, env);
    expect(wf2.state).toBe("drafting");
    expect(wf2.stateHistory?.at(-1)).toMatchObject({ from: "in_review", to: "drafting" });
    await expectWorkflowSsot("drafting");

    // Back to in_review for approval
    await submitReview(root, slug, "2026-12-29T02:00:00.000Z", key, env);

    // 3. approveDesign: in_review -> approved
    const approved = await approveDesign(
      root,
      slug,
      { requestId: "req-approve-1", note: "Lock v1.0" },
      "2026-12-29T03:00:00.000Z",
      async () => ({ commit: "abcdef123456" }),
      key,
      env,
    );
    expect(approved.workflow.state).toBe("approved");
    expect(approved.workflow.stateHistory?.at(-1)).toMatchObject({ from: "in_review", to: "approved", actor: "user" });
    await expectWorkflowSsot("approved");

    // 4. startRevision: approved -> drafting (preserving activeBaseline & bumping workingVersion)
    const wf4 = await startRevision(root, slug, "Refine header", "2026-12-29T04:00:00.000Z", key, env);
    expect(wf4.state).toBe("drafting");
    expect(wf4.activeBaseline).toBe("v1.0");
    expect(wf4.workingVersion).toBe("v1.1");
    expect(wf4.stateHistory?.at(-1)).toMatchObject({ from: "approved", to: "drafting", actor: "user" });
    await expectWorkflowSsot("drafting");

    // 5. discardRevision: drafting (with activeBaseline) -> approved
    const wf5 = await discardRevision(
      root,
      slug,
      { requestId: "req-discard-1" },
      "2026-12-29T05:00:00.000Z",
      async () => undefined,
      key,
      env,
    );
    expect(wf5.state).toBe("approved");
    expect(wf5.stateHistory?.at(-1)).toMatchObject({ from: "drafting", to: "approved", actor: "user" });
    await expectWorkflowSsot("approved");

    // 6. enterRevisingIfApproved: approved -> drafting (preserving activeBaseline)
    await enterRevisingIfApproved(root, slug, key, env);
    const wf6 = await readWorkflow(root, slug, key, env);
    expect(wf6.state).toBe("drafting");
    expect(wf6.activeBaseline).toBe("v1.0");
    expect(wf6.stateHistory?.at(-1)).toMatchObject({ from: "approved", to: "drafting", actor: "user" });
    await expectWorkflowSsot("drafting");

    // Discard back to approved, then test #7 recordRevisionChange: approved -> drafting
    await discardRevision(root, slug, { requestId: "req-discard-2" }, "2026-12-29T06:00:00.000Z", async () => undefined, key, env);
    const wf7 = await recordRevisionChange(
      root,
      slug,
      { artboardId: "home", kind: "modified", summary: "Tighten spacing" },
      "2026-12-29T07:00:00.000Z",
      key,
      env,
    );
    expect(wf7.workflow.state).toBe("drafting");
    expect(wf7.workflow.activeBaseline).toBe("v1.0");
    expect(wf7.workflow.stateHistory?.at(-1)).toMatchObject({ from: "approved", to: "drafting", actor: "agent" });
    await expectWorkflowSsot("drafting");

    // Discard back to approved, then test transitionAfterCommentsSent (approved -> drafting)
    await discardRevision(root, slug, { requestId: "req-discard-3" }, "2026-12-29T08:00:00.000Z", async () => undefined, key, env);
    await transitionAfterCommentsSent(root, slug, key, env);
    const wfCommentsOnApproved = await readWorkflow(root, slug, key, env);
    expect(wfCommentsOnApproved.state).toBe("drafting");
    expect(wfCommentsOnApproved.activeBaseline).toBe("v1.0");
    expect(wfCommentsOnApproved.stateHistory?.at(-1)).toMatchObject({ from: "approved", to: "drafting", actor: "user" });
    await expectWorkflowSsot("drafting");

    // Discard back to approved, then test #8 reconcileDesignWorkflow records delivery proof while keeping state `approved`
    await discardRevision(root, slug, { requestId: "req-discard-4" }, "2026-12-29T09:00:00.000Z", async () => undefined, key, env);
    const rec2 = await reconcileDesignWorkflow(
      root,
      slug,
      { actor: "reconciler", reason: "Shipped", delivery: { summary: "Shipped" } },
      "2026-12-29T11:00:00.000Z",
      key,
      env,
    );
    expect(rec2.changed).toBe(true);
    expect(rec2.workflow.state).toBe("approved");
    expect(rec2.workflow.delivery?.summary).toBe("Shipped");
    expect(rec2.workflow.stateHistory?.at(-1)).toMatchObject({ from: "approved", to: "approved", actor: "reconciler" });
    await expectWorkflowSsot("approved");

    // 9. undoLastReconcile: clears reconciler delivery & locks state on `approved`
    const undone = await undoLastReconcile(root, slug, {}, "2026-12-29T12:00:00.000Z", key, env);
    expect(undone.restoredState).toBe("approved");
    expect(undone.workflow.delivery).toBeNull();
    expect(undone.workflow.userLockedState).toBe(true);
    await expectWorkflowSsot("approved");

    // 10. setLibraryDesignState delegates through workflow-store & DESIGN_TRANSITION_TABLE
    const manual = await setLibraryDesignState(key, slug, "drafting", env);
    expect(manual.state).toBe("drafting");
    await expect(setLibraryDesignState(key, slug, "approved", env)).rejects.toThrow(/approveDesign/);
    const finalWf = await readWorkflow(root, slug, key, env);
    expect(finalWf.stateHistory?.at(-1)).toMatchObject({ from: "approved", to: "drafting", actor: "user" });
    expect(finalWf.stateHistory?.length).toBeGreaterThanOrEqual(14);
    await expectWorkflowSsot("drafting");
    expect(home).toBeTruthy();
  });
});

describe("deleteDesign handler SQLite cleanup + stateBus & modern design tool stateBus notifications", () => {
  it("deleteDesign cleans SQLite design_records, removes links, and emits stateBus notification", async () => {
    const { dataRoot, env } = await setupIsolatedEnv("pn-del-design-");
    const key = "dsn-ghost01";
    const slug = "landing";
    const workspaceId = `pn:key:${key}`;
    await seedDesign(workspaceId, slug, key, env);
    await updateDesignMeta(key, slug, { poolId: "pool:alpha", archived: false }, env);
    await setLibraryDesignState(key, slug, "in_review", env);

    const links = new LinkStore({ file: path.join(dataRoot, "links.json"), env });
    const ref = designRef(key, slug);
    await links.link({ relation: "design_space", fromType: "design", fromId: ref, toType: "space", toId: "wks_bound_1" });

    const stateBus = new WorkspaceStateBus();
    const events: WorkspaceStateEvent[] = [];
    stateBus.subscribe("wks_bound_1", (evt) => events.push(evt));

    const handlers = new Map<string, (input: unknown, context: unknown) => Promise<unknown>>();
    const server = {
      handle: (contract: { name: string }, fn: (input: unknown, context: unknown) => Promise<unknown>) => {
        handlers.set(contract.name, fn);
      },
    };
    registerHandlers(server as never, () => 1_700_000_000_000, { stateBus, links, env });

    const deleteHandler = handlers.get(deleteDesignRpc.name)!;
    const res = (await deleteHandler({ workspaceId, slug }, { paseo: {} })) as { trashedTo: string };
    expect(res.trashedTo).toMatch(/^\.trash\//);

    // Zero ghost rows left in SQLite `design_records`
    const metaAfter = await readDesignMeta(env);
    expect(metaAfter[ref]).toBeUndefined();
    const db = openUnifiedDb(dataRoot, env);
    const dbRow = db.prepare("SELECT id FROM design_records WHERE id = ?").get(ref);
    expect(dbRow).toBeUndefined();

    // Links removed
    const idx = await links.snapshotIndex();
    expect(idx.spacesByDesign.get(ref) ?? []).toEqual([]);

    // stateBus notified bound workspace
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ workspaceId: "wks_bound_1", reason: "design" });
  });

  it("retires legacy createDesignTools() aliases and emits stateBus notifications on all mutating modern design tools while staying silent on read-only tools", async () => {
    const { home, dataRoot, env } = await setupIsolatedEnv("pn-tools-bus-");
    const savedHome = process.env.PASEO_HOME;
    process.env.PASEO_HOME = home;
    const boards = new BoardStore(path.join(dataRoot, "boards"));
    try {
      const wsDir = path.join(home, "workspace");
      await mkdir(wsDir, { recursive: true });
      const slug = "demo";
      const key = "dsn-tools01";
      await seedDesign(wsDir, slug, key, env);

      const links = new LinkStore({ file: path.join(dataRoot, "links.json"), env });
      await links.link({ relation: "design_space", fromType: "design", fromId: designRef(key, slug), toType: "space", toId: "wks_linked" });

      const stateBus = new WorkspaceStateBus();
      const workspaceEvents: WorkspaceStateEvent[] = [];
      const linkedEvents: WorkspaceStateEvent[] = [];
      stateBus.subscribe("wks_active", (evt) => workspaceEvents.push(evt));
      stateBus.subscribe("wks_linked", (evt) => linkedEvents.push(evt));

      // Retired legacy 9 canvas alias tools return [] and are never registered again.
      expect(createDesignTools({ now: () => 1_700_000_000_000, stateBus, links })).toEqual([]);

      const tools = createAdminTools({ boards, links, stateBus, now: () => 1_700_000_000_000 });
      const tool = (name: string) => tools.find((candidate) => candidate.name === name)!;
      const ctx = { agent: { id: "agt-1", cwd: wsDir, workspaceId: "wks_active" }, paseo: {} } as never;
      const targetRef = `${key}/${slug}`;

      // Read-only tools must NOT emit stateBus events
      await tool("pm_query").execute({ entity: "designs" }, ctx);
      await tool("pm_get").execute({ entity: "design", id: targetRef }, ctx);
      expect(workspaceEvents).toHaveLength(0);

      // 1. design_mutate(add_reference)
      const pngPath = path.join(home, "shot.png");
      await writeFile(
        pngPath,
        await sharp({ create: { width: 320, height: 240, channels: 4, background: { r: 20, g: 90, b: 200, alpha: 1 } } })
          .png()
          .toBuffer(),
      );
      const refRes = await tool("design_mutate").execute({ op: "add_reference", designId: targetRef, title: "Ref Shot", source: pngPath }, ctx);
      expect(refRes.isError).toBeFalsy();
      expect(workspaceEvents).toHaveLength(1);
      expect(linkedEvents).toHaveLength(1);

      // 2. design_mutate(set_tweaks)
      const tweakRes = await tool("design_mutate").execute({
        op: "set_tweaks",
        designId: targetRef,
        tweaks: [{ id: "accent", label: "Accent", var: "--accent", type: "color", default: "#2563eb" }],
      }, ctx);
      expect(tweakRes.isError).toBeFalsy();
      expect(workspaceEvents).toHaveLength(2);

      // 3. design_mutate(add_decision)
      const decRes = await tool("design_mutate").execute({
        op: "add_decision",
        designId: targetRef,
        id: "d-tool01",
        title: "Layout mode",
        options: [{ label: "Grid", recommended: true }],
      }, ctx);
      expect(decRes.isError).toBeFalsy();
      expect(workspaceEvents).toHaveLength(3);

      // 4. design_mutate(resolve_comments)
      const comment = await store.addComment(
        wsDir,
        slug,
        "Fix heading",
        { artboardId: "home", dcId: "title", path: "body > main > h1", tag: "h1", text: "首页标题", html: "<h1></h1>", rect: { x: 0, y: 0, width: 10, height: 10 } },
        1_700_000_000_000,
        key,
        env,
      );
      const resolveRes = await tool("design_mutate").execute({
        op: "resolve_comments",
        designId: targetRef,
        resolutions: [{ comment: comment.number, note: "Fixed" }],
      }, ctx);
      expect(resolveRes.isError).toBeFalsy();
      expect(workspaceEvents).toHaveLength(4);

      // 5. design_transition(submit_review)
      const submitRes = await tool("design_transition").execute({ designId: targetRef, action: "submit_review" }, ctx);
      expect(submitRes.isError).toBeFalsy();
      expect(workspaceEvents).toHaveLength(5);

      // Approve so design_mutate(record_change) can enter revising
      await store.resolveDecision(wsDir, slug, { decisionId: "d-tool01", chosenOptionId: "option-1" }, "2026-12-29T01:00:00.000Z", key, env);
      await approveDesign(wsDir, slug, { requestId: "req-tools-approve" }, "2026-12-29T02:00:00.000Z", async () => ({ commit: "123456789abc" }), key, env);

      // 6. design_mutate(record_change)
      const changeRes = await tool("design_mutate").execute({
        op: "record_change",
        designId: targetRef,
        artboardId: "home",
        kind: "modified",
        summary: "Adjusted padding",
      }, ctx);
      expect(changeRes.isError).toBeFalsy();
      expect(workspaceEvents).toHaveLength(6);

      // 7. design_mutate(add_report)
      const reportRes = await tool("design_mutate").execute({
        op: "add_report",
        designId: targetRef,
        title: "Verify",
        kind: "verify",
        format: "markdown",
        content: "# OK",
      }, ctx);
      expect(reportRes.isError).toBeFalsy();
      expect(workspaceEvents).toHaveLength(7);
      expect(linkedEvents).toHaveLength(7);
      expect(workspaceEvents.every((evt) => evt.reason === "design")).toBe(true);
    } finally {
      boards.close();
      if (savedHome === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = savedHome;
    }
  });

  it("Wave-1A P0-3: page-ops shares withDesignDirLock with workflow-store/version-tree without re-entrant deadlock", async () => {
    const { env } = await setupIsolatedEnv("pn-w1a-lock-");
    const key = "dsn-lock01";
    const slug = "unified-lock";
    const root = `pn:key:${key}`;
    const dir = await seedDesign(root, slug, key, env);

    // Approve first so page-ops write triggers enterRevisingIfApprovedUnlocked inside the same lock without deadlocking.
    await submitReview(root, slug, "2026-12-29T01:00:00.000Z", key, env);
    await approveDesign(
      root,
      slug,
      { requestId: "req-lock-approve" },
      "2026-12-29T02:00:00.000Z",
      async () => ({ commit: "abcdef123456" }),
      key,
      env,
    );
    expect((await readWorkflow(root, slug, key, env)).state).toBe("approved");

    // addManualArtboard acquires withDesignDirLock and transitions approved -> drafting revision cleanly (zero deadlock).
    const added = await store.addManualArtboard(root, slug, { title: "Second Board" }, key, env);
    expect(added.artboard.id).toBe("second-board");
    expect((await readWorkflow(root, slug, key, env)).state).toBe("drafting");

    // Hold withDesignDirLock while invoking saveArtboardContent and moveArtboard -> both must wait until lock release!
    const timeline: string[] = [];
    let releaseOuter!: () => void;
    const outerGate = new Promise<void>((resolve) => {
      releaseOuter = resolve;
    });
    let outerAcquired!: () => void;
    const outerReady = new Promise<void>((resolve) => {
      outerAcquired = resolve;
    });

    const outerTask = withDesignDirLock(
      dir,
      async () => {
        timeline.push("outer-start");
        outerAcquired();
        await outerGate;
        timeline.push("outer-end");
      },
      env,
    );

    await outerReady;
    const savePromise = saveArtboardContent(
      root,
      slug,
      {
        artboardId: "home",
        mode: "html",
        html: "<!doctype html><html><body><h1>Serialized</h1></body></html>",
      },
      key,
      env,
    ).then((res) => {
      timeline.push("save-done");
      return res;
    });
    const movePromise = store.moveArtboard(root, slug, "home", { x: 40, y: 60 }, key, env).then(() => {
      timeline.push("move-done");
    });

    await new Promise<void>((resolve) => setTimeout(resolve, 35));
    expect(timeline).toEqual(["outer-start"]);

    releaseOuter();
    await Promise.all([outerTask, savePromise, movePromise]);
    expect(timeline).toEqual(["outer-start", "outer-end", "save-done", "move-done"]);
  });
});
