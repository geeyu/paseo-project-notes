import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  artboardSchema,
  defaultWorkflow,
  designDecisionSchema,
  designWorkflowFileSchema,
  effectiveArtboardLayout,
  manifestSchema,
  nextMinorVersion,
  normalizeStages,
  type DesignDecision,
  type Manifest,
} from "../shared/canvas/design";
import { groupRevisionRounds, overviewContentOf } from "../shared/canvas/view";
import {
  approveDesign as approveDesignRpc,
  deleteDesign,
  discardRevision as discardRevisionRpc,
  getDesign,
  getReport,
  resolveDecision as resolveDecisionRpc,
  startRevision as startRevisionRpc,
  submitReview as submitReviewRpc,
  syncRevisionToDev as syncRevisionToDevRpc,
} from "../shared/canvas/rpc";
import { designLibraryListRpc } from "../shared/report-rpc";
import contribute from "../index.server";
import { createAdminTools } from "../server/admin-tools";
import { registerHandlers } from "../server/canvas/handlers";
import * as store from "../server/canvas/store";
import { createDesignTools } from "../server/canvas/tools";
import { captureRevisionSnapshot, DesignLibrary, designLibraryRoot, listDesignTrash, listRevisionSnapshots, needsDevSyncFor, resolveRevisionSnapshotDir, restoreDesignSnapshot } from "../server/design-library";
import { DesignStatusService } from "../server/design-status";
import { designDir, designRoot } from "../server/canvas/paths";
import { LinkStore } from "../server/links";
import { BoardStore } from "../server/store";
import { closeUnifiedDb } from "../server/unified-db";
const PAGE = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>首页</title></head><body><main data-dc-id="main"><h1 data-dc-id="title">首页标题</h1></main></body></html>`;
const PAGE2 = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>流程</title></head><body><main data-dc-id="flow"><h1 data-dc-id="flow-title">主流程</h1></main></body></html>`;

const created: string[] = [];
afterEach(async () => {
  for (const dir of created.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function tempDir(prefix = "pn-workflow-"): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  created.push(dir);
  return dir;
}

const manifestOf = (overrides: Partial<Manifest> = {}): Manifest => ({
  version: 1,
  title: "结算页改版",
  kind: "prototype",
  ...overrides,
  artboards: overrides.artboards ?? [{ id: "home", title: "首页", file: "home.html", width: 1440 }],
});

async function seedDesign(root: string, slug = "checkout", manifest: Manifest = manifestOf(), designKey?: string): Promise<string> {
  const dir = designDir(root, slug, designKey);
  const base = designRoot(root, designKey);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(base, "canvas.json"), JSON.stringify({ version: 1 }));
  await writeFile(path.join(dir, "design.json"), JSON.stringify(manifest));
  await writeFile(path.join(dir, "home.html"), PAGE);
  await writeFile(path.join(dir, "flow.html"), PAGE2);
  return dir;
}

const decision = (id: string, overrides: Partial<DesignDecision> = {}): DesignDecision =>
  designDecisionSchema.parse({
    id,
    title: "首屏默认落点",
    blocking: true,
    options: [
      { id: "overview", label: "总览优先", recommended: true },
      { id: "first-board", label: "第一张画板" },
    ],
    status: "open",
    createdAt: "2026-12-19T00:00:00.000Z",
    ...overrides,
  });

describe("design data model and pure helpers", () => {
  it("keeps old manifests valid and normalizes stages from artboard groups", () => {
    const legacy = manifestSchema.parse({
      version: 1,
      title: "旧设计",
      kind: "prototype",
      artboards: [
        { id: "a1", title: "概念", file: "a1.html", width: 1440, group: "概念与边界" },
        { id: "a2", title: "流程", file: "a2.html", width: 1440, group: "完整流程" },
        { id: "a3", title: "另一张流程", file: "a3.html", width: 1440, group: "完整流程" },
      ],
    });
    const stages = normalizeStages(legacy);
    expect(stages.map((stage) => stage.title)).toEqual(["概念与边界", "完整流程"]);
    expect(stages.map((stage) => stage.order)).toEqual([0, 1]);
    expect(normalizeStages({ artboards: [{ id: "a1", title: "无分组", file: "a1.html", width: 1440 }] })[0]!.title).toBe("画板");

    const explicit = manifestSchema.parse({
      version: 1,
      title: "新设计",
      kind: "prototype",
      overview: { goal: "缩短结算路径", inScope: ["结算"], outOfScope: ["退款"] },
      stages: [
        { id: "concept", title: "01 概念与边界", kind: "concept", order: 0 },
        { id: "screens", title: "04 页面与状态", kind: "screens", order: 1 },
      ],
      artboards: [
        {
          id: "home",
          title: "首页",
          file: "home.html",
          width: 390,
          height: 844,
          stageId: "screens",
          layout: "fixed",
          viewport: "mobile",
        },
      ],
    });
    expect(normalizeStages(explicit).map((stage) => stage.id)).toEqual(["concept", "screens"]);
    expect(explicit.artboards[0]).toMatchObject({ stageId: "screens", layout: "fixed", viewport: "mobile" });
    expect(effectiveArtboardLayout({ height: 844 })).toBe("fixed");
    expect(effectiveArtboardLayout({ kind: "image" })).toBe("fixed");
    expect(effectiveArtboardLayout({})).toBe("flow");
    expect(effectiveArtboardLayout({ layout: "diagram", height: 600 })).toBe("diagram");
    expect(nextMinorVersion("v1.0")).toBe("v1.1");
    expect(nextMinorVersion("v2.3")).toBe("v2.4");
    expect(nextMinorVersion(null)).toBe("v1.0");
    expect(defaultWorkflow("2026-12-19T00:00:00.000Z")).toMatchObject({
      version: 1,
      state: "drafting",
      activeBaseline: null,
      workingVersion: "v1.0",
      pendingChanges: [],
      baselines: [],
      decisions: [],
    });
  });

  it("keeps legacy overview summary/goals/nonGoals aliases instead of stripping them", () => {
    const parsed = manifestSchema.parse({
      version: 1,
      title: "别名设计",
      kind: "prototype",
      overview: { summary: "把总览页补全", goals: ["目标一"], nonGoals: ["暂不做暗色"] },
      artboards: [{ id: "a1", title: "首页", file: "a1.html", width: 1440 }],
    });
    expect(parsed.overview).toEqual({ summary: "把总览页补全", goals: ["目标一"], nonGoals: ["暂不做暗色"] });
    expect(overviewContentOf(parsed)).toEqual({ goal: "把总览页补全", audience: "", inScope: ["目标一"], outOfScope: ["暂不做暗色"] });
    expect(overviewContentOf({ description: "描述回退" })).toEqual({ goal: "描述回退", audience: "", inScope: [], outOfScope: [] });
  });

  it("validates artboard fields and rejects unknown stageId when stages are declared", () => {
    expect(artboardSchema.parse({ id: "a", title: "A", file: "a.html", width: 390, layout: "diagram", viewport: "both" })).toMatchObject({
      layout: "diagram",
      viewport: "both",
    });
    const bad = manifestSchema.safeParse({
      version: 1,
      title: "坏设计",
      kind: "prototype",
      stages: [{ id: "concept", title: "概念", kind: "custom", order: 0 }],
      artboards: [{ id: "a", title: "A", file: "a.html", width: 390, stageId: "missing" }],
    });
    expect(bad.success).toBe(false);
  });
});

describe("workflow store state machine", () => {
  it("submits for review idempotently and rejects illegal transitions", async () => {
    const root = await tempDir();
    await seedDesign(root);
    await store.submitReview(root, "checkout", "2026-12-19T01:00:00.000Z");
    const again = await store.submitReview(root, "checkout", "2026-12-19T02:00:00.000Z");
    expect(again.state).toBe("in_review");
    expect(again.updatedAt).toBe("2026-12-19T01:00:00.000Z");

    const id = "d-aaaa1111";
    await store.addDecision(root, "checkout", decision(id), "2026-12-19T02:00:00.000Z");
    await expect(
      store.reconcileDesignWorkflow(root, "checkout", { targetState: "approved", actor: "reconciler", reason: "Skip baseline" }, "2026-12-19T02:30:00.000Z"),
    ).rejects.toThrow(/INVALID_STATE/);
    await expect(store.approveDesign(root, "checkout", { requestId: "r-blocked" }, "2026-12-19T03:00:00.000Z", async () => ({ commit: "abcdef1234567" }))).rejects.toThrow(/BLOCKING_DECISIONS_OPEN/);
    await store.resolveDecision(root, "checkout", { decisionId: id, chosenOptionId: "overview" }, "2026-12-19T03:00:00.000Z");
    const approved = await store.approveDesign(root, "checkout", { requestId: "r-approve", note: "初版" }, "2026-12-19T04:00:00.000Z", async () => ({ commit: "abcdef1234567" }));
    expect(approved.baseline).toMatchObject({ version: "v1.0", commit: "abcdef1234567", note: "初版" });
    expect(approved.workflow).toMatchObject({ state: "approved", activeBaseline: "v1.0", workingVersion: "v1.0", pendingChanges: [] });
    await expect(store.submitReview(root, "checkout")).rejects.toThrow(/INVALID_STATE/);
  });

  it("locks the first approval to v1.0 when drafting numbered the working version as v0.x", async () => {
    const root = await tempDir();
    const dir = await seedDesign(root);
    await writeFile(path.join(dir, "workflow.json"), JSON.stringify({
      version: 1, state: "in_review", activeBaseline: null, workingVersion: "v0.1", pendingChanges: [], baselines: [],
      decisions: [], updatedAt: "2026-12-19T00:00:00.000Z",
    }));
    const approved = await store.approveDesign(root, "checkout", { requestId: "r-v0" }, "2026-12-19T04:00:00.000Z", async () => ({ commit: "abcdef1234567" }));
    expect(approved.baseline.version).toBe("v1.0");
    expect(approved.workflow).toMatchObject({ state: "approved", activeBaseline: "v1.0", workingVersion: "v1.0" });
  });

  it("blocks open blocking decisions unless recommended defaults are accepted", async () => {
    const root = await tempDir();
    await seedDesign(root);
    await store.addDecision(root, "checkout", decision("d-block01"), "2026-12-19T00:00:00.000Z");
    await store.addDecision(root, "checkout", decision("d-soft01", { blocking: false }), "2026-12-19T00:00:00.000Z");
    await expect(store.approveDesign(root, "checkout", { requestId: "r-1" }, "2026-12-19T01:00:00.000Z", async () => ({ commit: "abcdef1234567" }))).rejects.toThrow(/BLOCKING_DECISIONS_OPEN/);
    const accepted = await store.approveDesign(
      root,
      "checkout",
      { requestId: "r-2", acceptRecommendedDefaults: true },
      "2026-12-19T01:00:00.000Z",
      async () => ({ commit: "abcdef1234567" }),
    );
    const blocking = accepted.workflow.decisions.find((item) => item.id === "d-block01")!;
    expect(blocking.status).toBe("resolved");
    expect(blocking.chosenOptionId).toBe("overview");
    expect(blocking.resolvedAt).toBe("2026-12-19T01:00:00.000Z");
    const soft = accepted.workflow.decisions.find((item) => item.id === "d-soft01")!;
    expect(soft.status).toBe("open");
  });

  it("never changes workflow.json when the snapshot fails", async () => {
    const root = await tempDir();
    const dir = await seedDesign(root);
    await store.submitReview(root, "checkout", "2026-12-19T00:00:00.000Z");
    const before = await readFile(path.join(dir, "workflow.json"), "utf8");
    await expect(
      store.approveDesign(root, "checkout", { requestId: "r-fail" }, "2026-12-19T01:00:00.000Z", async () => {
        throw new Error("git snapshot failed");
      }),
    ).rejects.toThrow("git snapshot failed");
    expect(await readFile(path.join(dir, "workflow.json"), "utf8")).toBe(before);
    expect((await store.readWorkflow(root, "checkout")).state).toBe("in_review");
  });

  it("replays approve by requestId without snapshotting twice", async () => {
    const root = await tempDir();
    await seedDesign(root);
    const snapshot = vi.fn(async () => ({ commit: "abcdef1234567" }));
    const first = await store.approveDesign(root, "checkout", { requestId: "r-same" }, "2026-12-19T01:00:00.000Z", snapshot);
    const second = await store.approveDesign(root, "checkout", { requestId: "r-same" }, "2026-12-19T02:00:00.000Z", snapshot);
    expect(snapshot).toHaveBeenCalledTimes(1);
    expect(second).toEqual(first);
    await expect(store.approveDesign(root, "checkout", { requestId: "r-new" }, "2026-12-19T03:00:00.000Z", snapshot)).rejects.toThrow(/INVALID_STATE/);
  });

  it("starts revisions, records changes, confirms v1.1 and syncs dev agents", async () => {
    const root = await tempDir();
    await seedDesign(root, "checkout", manifestOf({ artboards: [
      { id: "home", title: "首页", file: "home.html", width: 1440 },
      { id: "flow", title: "流程", file: "flow.html", width: 1440 },
    ] }));
    await expect(store.startRevision(root, "checkout", undefined, "2026-12-19T00:00:00.000Z")).rejects.toThrow();
    await store.submitReview(root, "checkout", "2026-12-19T00:00:00.000Z");
    await store.approveDesign(root, "checkout", { requestId: "r-a1" }, "2026-12-19T01:00:00.000Z", async () => ({ commit: "1111111aaaa" }));
    const revising = await store.startRevision(root, "checkout", "调整流程", "2026-12-19T02:00:00.000Z");
    expect(revising).toMatchObject({ state: "drafting", activeBaseline: "v1.0", workingVersion: "v1.1" });
    expect((await store.startRevision(root, "checkout", undefined, "2026-12-19T03:00:00.000Z")).state).toBe("drafting");

    await store.recordRevisionChange(root, "checkout", { artboardId: "flow", kind: "modified", summary: "补充异常分支" }, "2026-12-19T03:00:00.000Z");
    await store.recordRevisionChange(root, "checkout", { artboardId: "flow", kind: "modified", summary: "补充异常分支与失败重试" }, "2026-12-19T03:01:00.000Z");
    const pending = (await store.readWorkflow(root, "checkout")).pendingChanges;
    expect(pending).toHaveLength(1);
    expect(pending[0]!.summary).toContain("失败重试");

    const approved = await store.approveDesign(root, "checkout", { requestId: "r-a2" }, "2026-12-19T04:00:00.000Z", async () => ({ commit: "2222222bbbb" }));
    expect(approved.baseline).toMatchObject({ version: "v1.1", changes: [{ artboardId: "flow", kind: "modified" }] });
    expect(approved.workflow.activeBaseline).toBe("v1.1");
    expect(approved.workflow.pendingChanges).toEqual([]);

    const synced = await store.markRevisionSynced(root, "checkout", { baselineVersion: "v1.1", agentId: "agent-dev", requestId: "r-sync" }, "2026-12-19T05:00:00.000Z");
    expect(synced.baselines.find((item) => item.version === "v1.1")!.syncedAgentIds).toEqual(["agent-dev"]);
    const replay = await store.markRevisionSynced(root, "checkout", { baselineVersion: "v1.1", agentId: "agent-other", requestId: "r-sync" }, "2026-12-19T06:00:00.000Z");
    expect(replay.baselines.find((item) => item.version === "v1.1")!.syncedAgentIds).toEqual(["agent-dev"]);
  });

  it("discards a revision by restoring the baseline snapshot and keeps workflow intact on restore failure", async () => {
    const root = await tempDir();
    await seedDesign(root);
    await store.submitReview(root, "checkout", "2026-12-19T00:00:00.000Z");
    await store.approveDesign(root, "checkout", { requestId: "r-a1" }, "2026-12-19T01:00:00.000Z", async () => ({ commit: "1111111aaaa" }));
    await store.startRevision(root, "checkout", undefined, "2026-12-19T02:00:00.000Z");
    await store.recordRevisionChange(root, "checkout", { artboardId: "home", kind: "modified", summary: "改标题" }, "2026-12-19T03:00:00.000Z");

    await expect(store.discardRevision(root, "checkout", {}, "2026-12-19T04:00:00.000Z", async () => {
      throw new Error("restore failed");
    })).rejects.toThrow("restore failed");
    expect((await store.readWorkflow(root, "checkout")).state).toBe("drafting");

    const versions: string[] = [];
    const restored = await store.discardRevision(root, "checkout", { requestId: "r-discard" }, "2026-12-19T04:00:00.000Z", async (version) => {
      versions.push(version);
    });
    expect(versions).toEqual(["v1.0"]);
    expect(restored).toMatchObject({ state: "approved", activeBaseline: "v1.0", pendingChanges: [] });
    const replay = await store.discardRevision(root, "checkout", { requestId: "r-discard" }, "2026-12-19T05:00:00.000Z", async () => {
      throw new Error("must not restore twice");
    });
    expect(replay.state).toBe("approved");
  });

  it("resolves decisions and prevents agents from overwriting resolved ones", async () => {
    const root = await tempDir();
    await seedDesign(root);
    await store.addDecision(root, "checkout", decision("d-open001"), "2026-12-19T00:00:00.000Z");
    const resolved = await store.resolveDecision(root, "checkout", { decisionId: "d-open001", chosenOptionId: "first-board", resolutionNote: "先看画板" }, "2026-12-19T01:00:00.000Z");
    expect(resolved.decision).toMatchObject({ status: "resolved", chosenOptionId: "first-board", resolutionNote: "先看画板", resolvedAt: "2026-12-19T01:00:00.000Z" });
    await expect(
      store.addDecision(root, "checkout", decision("d-open001", { title: "被覆盖" }), "2026-12-19T02:00:00.000Z"),
    ).rejects.toThrow(/DECISION_RESOLVED/);
    const changed = await store.resolveDecision(root, "checkout", { decisionId: "d-open001", chosenOptionId: "overview" }, "2026-12-19T03:00:00.000Z");
    expect(changed.decision.chosenOptionId).toBe("overview");
    expect(changed.decision.resolvedAt).toBe("2026-12-19T03:00:00.000Z");
  });

  it("auto-enters revising on canvas edits and comments, and returns in_review to drafting on sent comments", async () => {
    const root = await tempDir();
    await seedDesign(root, "checkout", manifestOf({ artboards: [
      { id: "home", title: "首页", file: "home.html", width: 1440 },
      { id: "flow", title: "流程", file: "flow.html", width: 1440 },
    ] }));
    const expected = createHash("sha1").update(await readFile(path.join(designDir(root, "checkout"), "home.html"), "utf8")).digest("hex").slice(0, 16);

    await store.submitReview(root, "checkout", "2026-12-19T00:00:00.000Z");
    expect((await store.readWorkflow(root, "checkout")).state).toBe("in_review");
    const comment = await store.addComment(root, "checkout", "标题太大", { artboardId: "home", dcId: "title", path: "body > main:nth-of-type(1) > h1:nth-of-type(1)", tag: "h1", text: "首页标题", html: "<h1></h1>", rect: { x: 0, y: 0, width: 10, height: 10 } }, 1);
    await store.markSent(root, "checkout", [comment.id], 2);
    expect((await store.readWorkflow(root, "checkout")).state).toBe("drafting");

    await store.submitReview(root, "checkout", "2026-12-19T01:00:00.000Z");
    await store.approveDesign(root, "checkout", { requestId: "r-a1" }, "2026-12-19T02:00:00.000Z", async () => ({ commit: "1111111aaaa" }));

    await store.moveElement(root, "checkout", "home", "title", { left: "10px" }, expected);
    expect((await store.readWorkflow(root, "checkout")).state).toBe("drafting");
    expect((await store.readWorkflow(root, "checkout")).workingVersion).toBe("v1.1");

    // Reset to approved through discard, then verify tweaks and addArtboard also enter drafting revision.
    await store.discardRevision(root, "checkout", {}, "2026-12-19T03:00:00.000Z", async () => undefined);
    await store.addArtboard(root, "checkout", { id: "extra", title: "补充", file: "extra.html", width: 1440 });
    expect((await store.readWorkflow(root, "checkout")).state).toBe("drafting");
  });

  it("rejects unknown report paths and serves attached report content by format", async () => {
    const root = await tempDir();
    const dir = await seedDesign(root);
    const md = await store.addReport(root, "checkout", {
      id: "r-research1",
      title: "现状调研",
      kind: "research",
      format: "markdown",
      fileName: "research-auth.md",
      content: "# 调研\n\n现状说明",
    }, "2026-12-19T00:00:00.000Z");
    expect(md.file).toBe("reports/research-auth.md");
    expect((await store.readReportContent(root, "checkout", md.id)).markdown).toContain("现状说明");

    const html = await store.addReport(root, "checkout", {
      id: "r-review1",
      title: "视觉评审",
      kind: "review",
      format: "html",
      content: "<article>评审结论</article>",
    }, "2026-12-19T01:00:00.000Z");
    expect(html.file).toBe("reports/r-review1.html");
    expect((await store.readReportContent(root, "checkout", html.id)).html).toContain("评审结论");

    const compare = await store.addReport(root, "checkout", {
      id: "r-verify1",
      title: "验收对照",
      kind: "verify",
      format: "compare",
      content: JSON.stringify({
        baselineVersion: "v1.0",
        verdict: "pass_with_notes",
        summary: "基本一致",
        pairs: [{ title: "首页", artboardId: "home", referenceFile: "references/home.webp", matched: true }],
        checklist: [{ id: "c1", label: "标题一致", checked: true, evidence: "截图" }],
      }),
    }, "2026-12-19T02:00:00.000Z");
    const body = await store.readReportContent(root, "checkout", compare.id);
    expect(body.compare).toMatchObject({ verdict: "pass_with_notes", pairs: [{ artboardId: "home", matched: true }] });

    await expect(store.addReport(root, "checkout", {
      id: "r-evil01",
      title: "越界",
      kind: "note",
      format: "markdown",
      fileName: "../evil.md",
      content: "x",
    }, "2026-12-19T03:00:00.000Z")).rejects.toThrow(/INVALID_REPORT_FILE/);
    await expect(store.addReport(root, "checkout", {
      id: "r-evil02",
      title: "越界",
      kind: "note",
      format: "markdown",
      fileName: "reports/evil.md",
      content: "x",
    }, "2026-12-19T03:00:00.000Z")).rejects.toThrow(/INVALID_REPORT_FILE/);
    await expect(stat(path.join(root, "evil.md"))).rejects.toThrow();

    // A report index pointing outside reports/ is refused on read.
    await writeFile(path.join(dir, "reports.json"), JSON.stringify({
      version: 1,
      reports: [{ ...md, file: "secrets.md" }],
    }));
    // The schema refuses the unsafe file before it is even served; any thrown error is a refusal.
    await expect(store.readReportContent(root, "checkout", md.id)).rejects.toThrow();

    // A symlink inside reports/ pointing outside the design folder is refused on read.
    const secret = path.join(root, "secret.md");
    await writeFile(secret, "# 外部文件");
    await symlink(secret, path.join(dir, "reports", "link.md"));
    await writeFile(path.join(dir, "reports.json"), JSON.stringify({
      version: 1,
      reports: [{ ...md, id: "r-symlink", file: "reports/link.md" }],
    }));
    await expect(store.readReportContent(root, "checkout", "r-symlink")).rejects.toThrow(/INVALID_REPORT_FILE/);
  });
});

describe("agent narrow tools", () => {
  it("retires legacy createDesignTools() aliases and exposes canonical design tools without approve", () => {
    expect(createDesignTools(() => 1_700_000_000_000)).toEqual([]);
    const tools = createAdminTools({ now: () => 1_700_000_000_000 });
    const names = tools.map((tool) => tool.name);
    expect(names).toEqual(expect.arrayContaining(["design_create", "design_mutate", "design_check", "design_transition", "design_share"]));
    expect(names.some((name) => /approve/i.test(name))).toBe(false);
    expect(names).not.toContain("design_submit_review");
    expect(names).not.toContain("design_add_decision");
  });

  it("records decisions, changes, review submission and reports within permissions", async () => {
    const prevHome = process.env.PASEO_HOME;
    const home = await tempDir("pn-agent-tools-");
    process.env.PASEO_HOME = home;
    const dataRoot = path.join(home, "plugin-data", "paseo-project-notes");
    await mkdir(dataRoot, { recursive: true });
    const boards = new BoardStore(path.join(dataRoot, "boards"));
    const links = new LinkStore({ file: path.join(dataRoot, "links.json") });
    try {
      const designKey = "dsn-wfperm01";
      const root = `pn:key:${designKey}`;
      await seedDesign(root, "checkout", manifestOf(), designKey);
      const tools = createAdminTools({ boards, links, now: () => 1_700_000_000_000 });
      const tool = (name: string) => tools.find((candidate) => candidate.name === name)!;
      const context = { agent: { id: "agent-design", cwd: home, workspaceId: null }, paseo: {} } as never;
      const designId = `${designKey}/checkout`;

      const added = await tool("design_mutate").execute({
        op: "add_decision",
        designId,
        id: "d-agent001",
        title: "是否保留快速结算",
        options: [
          { label: "保留", recommended: true },
          { label: "移除" },
        ],
      }, context);
      expect(added.isError).toBeFalsy();
      expect(added.structuredContent).toMatchObject({ decision: { id: "d-agent001", status: "open", options: [{ id: "option-1", recommended: true }, { id: "option-2" }] } });

      await store.resolveDecision(root, "checkout", { decisionId: "d-agent001", chosenOptionId: "option-1" }, "2026-12-19T00:00:00.000Z", designKey);
      const overwrite = await tool("design_mutate").execute({
        op: "add_decision",
        designId,
        id: "d-agent001",
        title: "被覆盖",
        options: [{ label: "x" }],
      }, context);
      expect(overwrite.isError).toBe(true);
      expect(overwrite.text).toContain("DECISION_RESOLVED");

      const submit = await tool("design_transition").execute({ designId, action: "submit_review" }, context);
      expect(submit.isError).toBeFalsy();
      expect((await store.readWorkflow(root, "checkout", designKey)).state).toBe("in_review");

      await store.approveDesign(root, "checkout", { requestId: "r-tool" }, "2026-12-19T01:00:00.000Z", async () => ({ commit: "1111111aaaa" }), designKey);
      const change = await tool("design_mutate").execute({ op: "record_change", designId, artboardId: "home", kind: "modified", summary: "调整间距" }, context);
      expect(change.isError).toBeFalsy();
      expect((await store.readWorkflow(root, "checkout", designKey))).toMatchObject({ state: "drafting", activeBaseline: "v1.0", workingVersion: "v1.1" });

      const report = await tool("design_mutate").execute({
        op: "add_report",
        designId,
        title: "评审结论",
        kind: "review",
        format: "markdown",
        content: "# 评审\n\n通过",
      }, context);
      expect(report.isError).toBeFalsy();
      expect(report.structuredContent).toMatchObject({ report: { baselineVersion: "v1.0", kind: "review", format: "markdown" } });
      const saved = await store.readReports(root, "checkout", designKey);
      expect(saved.reports).toHaveLength(1);
      const reportFile = await readFile(path.join(designDir(root, "checkout", designKey), saved.reports[0]!.file), "utf8");
      expect(reportFile).toContain("通过");

      const badReport = await tool("design_mutate").execute({
        op: "add_report",
        designId,
        title: "越界",
        kind: "note",
        format: "markdown",
        fileName: "../escape.md",
        content: "x",
      }, context);
      expect(badReport.isError).toBe(true);
    } finally {
      boards.close();
      closeUnifiedDb(dataRoot);
      if (prevHome === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = prevHome;
    }
  });
});

describe("server RPC handlers and library integration", () => {
  const itemId = "11111111-1111-4111-8111-111111111111";
  const key = `note-${itemId}`;
  let home = "";
  let repo = "";
  let saved: Record<string, string | undefined> = {};

  beforeAll(async () => {
    saved = { home: process.env.PASEO_HOME };
    const base = await mkdtemp(path.join(tmpdir(), "pn-workflow-rpc-"));
    created.push(base);
    home = path.join(base, "home");
    process.env.PASEO_HOME = home;
    repo = designLibraryRoot();
    await mkdir(path.join(repo, key), { recursive: true });
    await writeFile(path.join(repo, key, "canvas.json"), JSON.stringify({ version: 1 }));
  });

  afterAll(() => {
    if (saved.home === undefined) delete process.env.PASEO_HOME; else process.env.PASEO_HOME = saved.home;
  });

  function harness(options: {
    agents?: unknown[];
    sent?: string[];
    deferredSend?: { enqueue: (input: { agentId: string; text: string; messageId: string; source?: string }, paseo?: unknown) => Promise<unknown> } | null;
    launchRecords?: () => Promise<unknown[]>;
    listActiveAgentIds?: (paseo: unknown) => Promise<Set<string> | null>;
  } = {}) {
    const handlers = new Map<string, (input: unknown, context: unknown) => Promise<unknown>>();

    const paseo = {
      agents: {
        list: vi.fn(async () => ({ entries: options.agents ?? [] })),
        ref: (id: string) => ({ send: vi.fn(async (text: string) => { options.sent?.push(`${id}:${text}`); }) }),
      },
      workspaces: { ref: () => { throw new Error("synthetic workspace ids must not reach the daemon"); } },
    } as never;
    const deferredSend = options.deferredSend ?? {
      enqueue: async (input: { agentId: string; text: string; messageId: string }) => {
        options.sent?.push(`${input.agentId}:${input.text}`);
        return { messageId: input.messageId, agentId: input.agentId, key: "k", source: "设计稿同步", preview: input.text.slice(0, 20), createdAt: 1, at: 1, state: "sent", note: "" };
      },
    };
    registerHandlers(
      { handle: (rpc: { name: string }, fn: (input: unknown, context: unknown) => Promise<unknown>) => handlers.set(rpc.name, fn) } as never,
      () => 1_700_000_000_000,
      {
        deferredSend: deferredSend as never,
        ...(options.launchRecords ? { launchRecords: options.launchRecords as never } : {}),
        ...(options.listActiveAgentIds ? { listActiveAgentIds: options.listActiveAgentIds } : {}),
      },
    );
    const call = async <T>(rpc: { name: string; input: { parse(value: unknown): unknown }; output: { parse(value: unknown): unknown } }, input: unknown): Promise<T> => {
      const handler = handlers.get(rpc.name);
      if (!handler) throw new Error(`No handler for ${rpc.name}`);
      return rpc.output.parse(await handler(rpc.input.parse(input), { paseo })) as T;
    };
    return { call, paseo };
  }

  async function writeSyntheticDesign(slug: string, manifest: Manifest = manifestOf({ artboards: [
    { id: "home", title: "首页", file: "home.html", width: 1440, group: "页面" },
    { id: "flow", title: "流程", file: "flow.html", width: 1440, group: "流程" },
  ] })): Promise<string> {
    const dir = path.join(repo, key, slug);
    await rm(dir, { recursive: true, force: true });
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "design.json"), JSON.stringify(manifest));
    await writeFile(path.join(dir, "home.html"), PAGE);
    await writeFile(path.join(dir, "flow.html"), PAGE2);
    return dir;
  }

  it("serves get_design with derived stages, workflow, reports and dev agents, and runs the full revision loop", async () => {
    const slug = "flow-loop";
    const dir = await writeSyntheticDesign(slug);
    const agents = [
      { agent: { id: "agent-design", title: "设计", status: "idle", labels: { "project-notes.item-id": itemId, "design-canvas/enabled": "true" } } },
      { agent: { id: "agent-dev", title: "实现", status: "idle", labels: { "project-notes.item-id": itemId } } },
    ];
    const sent: string[] = [];
    const { call } = harness({ agents, sent });
    const workspaceId = `pn:key:${key}`;

    const initial = await call<{ stages: Array<{ id: string; title: string }>; workflow: { state: string }; reports: unknown[]; devAgents: Array<{ agentId: string; syncedVersion: string | null }> }>(getDesign, { workspaceId, slug });
    expect(initial.stages.map((stage) => stage.title)).toEqual(["页面", "流程"]);
    expect(initial.workflow.state).toBe("drafting");
    expect(initial.reports).toEqual([]);
    expect(initial.devAgents).toEqual([{ agentId: "agent-dev", title: "实现", status: "idle", syncedVersion: null }]);

    const submitted = await call<{ workflow: { state: string } }>(submitReviewRpc, { workspaceId, slug });
    expect(submitted.workflow.state).toBe("in_review");

    const approved = await call<{ workflow: { state: string; activeBaseline: string }; baseline: { version: string; commit: string }; snapshotCommit: string }>(approveDesignRpc, {
      workspaceId, slug, requestId: "rpc-approve-1", note: "基线 v1.0",
    });
    expect(approved.workflow).toMatchObject({ state: "approved", activeBaseline: "v1.0" });
    expect(approved.baseline.version).toBe("v1.0");
    expect(approved.snapshotCommit).toMatch(/^[0-9a-f]{12}$/);
    const replay = await call<{ snapshotCommit: string }>(approveDesignRpc, { workspaceId, slug, requestId: "rpc-approve-1" });
    expect(replay.snapshotCommit).toBe(approved.snapshotCommit);

    const historical = await call<{ workflow: { state: string; activeBaseline: string; workingVersion: string; pendingChanges: unknown[]; baselines: Array<{ version: string }> } }>(getDesign, {
      workspaceId, slug, baselineVersion: "v1.0",
    });
    expect(historical.workflow).toMatchObject({ state: "approved", activeBaseline: "v1.0", workingVersion: "v1.0", pendingChanges: [] });
    expect(historical.workflow.baselines.map((baseline) => baseline.version)).toEqual(["v1.0"]);

    const revision = await call<{ workflow: { state: string; workingVersion: string } }>(startRevisionRpc, { workspaceId, slug, reason: "开发中发现遗漏" });
    expect(revision.workflow).toMatchObject({ state: "drafting", activeBaseline: "v1.0", workingVersion: "v1.1" });
    await writeFile(path.join(dir, "flow.html"), `${PAGE2}<!-- v1.1 -->`);
    await store.recordRevisionChange(repo, slug, { artboardId: "flow", kind: "modified", summary: "补充异常分支" }, "2026-12-19T01:00:00.000Z", key);

    const approved2 = await call<{ baseline: { version: string; changes: Array<{ artboardId?: string; summary: string }> }; workflow: { activeBaseline: string } }>(approveDesignRpc, {
      workspaceId, slug, requestId: "rpc-approve-2",
    });
    expect(approved2.baseline.version).toBe("v1.1");
    expect(approved2.workflow.activeBaseline).toBe("v1.1");
    expect(approved2.baseline.changes[0]).toMatchObject({ artboardId: "flow", summary: "补充异常分支" });

    const synced = await call<{ syncedAgentId: string; sentMessagePreview: string; workflow: { baselines: Array<{ version: string; syncedAgentIds: string[] }> } }>(syncRevisionToDevRpc, {
      workspaceId, slug, baselineVersion: "v1.1", requestId: "rpc-sync-1",
    });
    expect(synced.syncedAgentId).toBe("agent-dev");
    expect(synced.sentMessagePreview).toContain("v1.1");
    expect(synced.sentMessagePreview).toContain("flow.html");
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("agent-dev:设计稿");

    const syncReplay = await call<{ syncedAgentId: string }>(syncRevisionToDevRpc, { workspaceId, slug, baselineVersion: "v1.1", requestId: "rpc-sync-1" });
    expect(syncReplay.syncedAgentId).toBe("agent-dev");
    expect(sent).toHaveLength(1);

    const afterSync = await call<{ devAgents: Array<{ agentId: string; syncedVersion: string | null }> }>(getDesign, { workspaceId, slug });
    expect(afterSync.devAgents[0]!.syncedVersion).toBe("v1.1");

    const report = await store.addReport(repo, slug, {
      id: "r-loop001",
      title: "验收报告",
      kind: "verify",
      format: "markdown",
      baselineVersion: "v1.1",
      content: "# 验收\n\n通过",
    }, "2026-12-19T02:00:00.000Z", key);
    const served = await call<{ meta: { id: string; baselineVersion: string | null }; markdown: string }>(getReport, { workspaceId, slug, reportId: report.id });
    expect(served.meta).toMatchObject({ id: "r-loop001", baselineVersion: "v1.1" });
    expect(served.markdown).toContain("通过");
    const view = await call<{ reports: Array<{ id: string }> }>(getDesign, { workspaceId, slug });
    expect(view.reports.map((item) => item.id)).toEqual(["r-loop001"]);
  });

  it("records the active conversation as synced on approve and sends an explicit sync target only to it", async () => {
    const slug = "chat-loop";
    await writeSyntheticDesign(slug, manifestOf({ artboards: [{ id: "home", title: "首页", file: "home.html", width: 1440 }] }));
    const agents = [
      { agent: { id: "agent-dev", title: "旧实现页", status: "idle", labels: { "project-notes.item-id": itemId } } },
    ];
    const sent: string[] = [];
    const { call } = harness({ agents, sent });
    const workspaceId = `pn:key:${key}`;
    await call(submitReviewRpc, { workspaceId, slug });
    const approved = await call<{ workflow: { baselines: Array<{ version: string; syncedAgentIds: string[] }> }; baseline: { syncedAgentIds: string[] } }>(approveDesignRpc, {
      workspaceId, slug, requestId: "rpc-approve-chat", syncedAgentId: "agent-chat-1",
    });
    expect(approved.baseline.syncedAgentIds).toEqual(["agent-chat-1"]);
    expect(approved.workflow.baselines[0]!.syncedAgentIds).toEqual(["agent-chat-1"]);
    expect(needsDevSyncFor(approved.workflow as never, ["agent-chat-1"])).toBe(false);
    const synced = await call<{ syncedAgentId: string; workflow: { baselines: Array<{ syncedAgentIds: string[] }> } }>(syncRevisionToDevRpc, {
      workspaceId, slug, baselineVersion: "v1.0", requestId: "rpc-sync-chat", targetAgentId: "agent-chat-1",
    });
    expect(synced.syncedAgentId).toBe("agent-chat-1");
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("agent-chat-1:设计稿");
    expect(synced.workflow.baselines[0]!.syncedAgentIds).toContain("agent-chat-1");
  });

  it("removes a deleted design through the library trash and supports explicit cleaning", async () => {
    const slug = "trash-unified";
    await writeSyntheticDesign(slug, manifestOf({ artboards: [{ id: "home", title: "首页", file: "home.html", width: 1440 }] }));
    const { call } = harness();
    const workspaceId = `pn:key:${key}`;
    const trashed = await call<{ trashedTo: string }>(deleteDesign, { workspaceId, slug });
    expect(trashed.trashedTo).toMatch(/^\.trash\//);
    expect(await store.listSlugs(repo, key)).not.toContain(slug);
    expect((await listDesignTrash(key)).map(entry => entry.slug)).toContain(slug);
    const library = new DesignLibrary(repo);
    const cleaned = await library.cleanDesign(key, slug);
    expect(cleaned.removed.some(item => item.includes("/.trash/"))).toBe(true);
    expect(await listDesignTrash(key)).toEqual([]);
  });

  it("sends revision sync through the injected deferred-send ledger exactly once under concurrent duplicate clicks", async () => {
    const slug = "sync-ledger";
    await writeSyntheticDesign(slug, manifestOf({ artboards: [{ id: "home", title: "首页", file: "home.html", width: 1440 }] }));
    const agents = [
      { agent: { id: "agent-dev", title: "实现", status: "idle", labels: { "project-notes.item-id": itemId } } },
    ];
    const sent: string[] = [];
    const enqueue = vi.fn(async (input: { agentId: string; text: string; messageId: string }) => {
      sent.push(`${input.agentId}:${input.text}`);
      return { messageId: input.messageId, agentId: input.agentId, key: "k", source: "设计稿同步", preview: input.text.slice(0, 20), createdAt: 1, at: 1, state: "sent", note: "" };
    });
    const { call } = harness({ agents, deferredSend: { enqueue } });
    const workspaceId = `pn:key:${key}`;
    await call(submitReviewRpc, { workspaceId, slug });
    await call(approveDesignRpc, { workspaceId, slug, requestId: "rpc-ledger-approve" });
    const [first, second] = await Promise.all([
      call<{ syncedAgentId: string; workflow: { processedRequestIds?: string[] } }>(syncRevisionToDevRpc, { workspaceId, slug, baselineVersion: "v1.0", requestId: "rpc-ledger-sync" }),
      call<{ syncedAgentId: string; workflow: { processedRequestIds?: string[] } }>(syncRevisionToDevRpc, { workspaceId, slug, baselineVersion: "v1.0", requestId: "rpc-ledger-sync" }),
    ]);
    expect(first.syncedAgentId).toBe("agent-dev");
    expect(second.syncedAgentId).toBe("agent-dev");
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(sent).toEqual([expect.stringContaining("agent-dev:设计稿")]);
    const workflow = await store.readWorkflow(repo, slug, key);
    expect((workflow.processedRequestIds ?? []).filter(id => id === "rpc-ledger-sync")).toHaveLength(1);
  });

  it("excludes bound launch records from development agents using the injected launch cache", async () => {
    const slug = "bound-cache";
    await writeSyntheticDesign(slug, manifestOf({ artboards: [{ id: "home", title: "首页", file: "home.html", width: 1440 }] }));
    const agents = [
      { agent: { id: "agent-dev", title: "实现", status: "idle", labels: { "project-notes.item-id": itemId } } },
    ];
    const bound = harness({
      agents,
      launchRecords: async () => [{ itemId, agentId: "agent-dev", stage: "started", archivedAt: null, bound: true, workflowStage: "implement" }],
    });
    const workspaceId = `pn:key:${key}`;
    expect((await bound.call<{ devAgents: unknown[] }>(getDesign, { workspaceId, slug })).devAgents).toEqual([]);
    const free = harness({ agents, launchRecords: async () => [] });
    expect((await free.call<{ devAgents: Array<{ agentId: string }> }>(getDesign, { workspaceId, slug })).devAgents.map(agent => agent.agentId)).toEqual(["agent-dev"]);
  });

  it("discards a revision by restoring the baseline files from the snapshot library", async () => {
    const slug = "discard-loop";
    const dir = await writeSyntheticDesign(slug, manifestOf({ artboards: [{ id: "home", title: "首页", file: "home.html", width: 1440 }] }));
    const { call } = harness();
    const workspaceId = `pn:key:${key}`;
    await call(submitReviewRpc, { workspaceId, slug });
    const approved = await call<{ baseline: { commit: string } }>(approveDesignRpc, { workspaceId, slug, requestId: "rpc-discard-approve" });
    await call(startRevisionRpc, { workspaceId, slug });
    await writeFile(path.join(dir, "home.html"), "<!doctype html><html><body>改坏了</body></html>");
    await store.recordRevisionChange(workspaceId, slug, { artboardId: "home", kind: "modified", summary: "改坏" }, "2026-12-19T01:00:00.000Z");

    const discarded = await call<{ workflow: { state: string; activeBaseline: string; pendingChanges: unknown[] } }>(discardRevisionRpc, {
      workspaceId, slug, confirm: true, requestId: "rpc-discard-1",
    });
    expect(discarded.workflow).toMatchObject({ state: "approved", activeBaseline: "v1.0", pendingChanges: [] });
    expect(await readFile(path.join(dir, "home.html"), "utf8")).toBe(PAGE);
    const workflow = JSON.parse(await readFile(path.join(dir, "workflow.json"), "utf8")) as { state: string; activeBaseline: string };
    expect(workflow.state).toBe("approved");
    expect(workflow.activeBaseline).toBe("v1.0");
    expect(approved.baseline.commit).toMatch(/^[0-9a-f]{12}$/);

    // Direct restore helper rejects traversal in key/slug/version.
    await expect(restoreDesignSnapshot({ key: "../evil", slug, version: "v1.0", targetDir: dir })).rejects.toThrow();
    await expect(restoreDesignSnapshot({ key, slug, version: "../../etc", targetDir: dir })).rejects.toThrow();
  });

  it("resolves decisions through RPC and rejects unknown decisions", async () => {
    const slug = "decision-rpc";
    await writeSyntheticDesign(slug, manifestOf({ artboards: [{ id: "home", title: "首页", file: "home.html", width: 1440 }] }));
    const { call } = harness();
    const workspaceId = `pn:key:${key}`;
    await store.addDecision(workspaceId, slug, decision("d-rpc001"), "2026-12-19T00:00:00.000Z");
    const resolved = await call<{ decision: { status: string; chosenOptionId: string }; workflow: { decisions: Array<{ id: string; status: string }> } }>(resolveDecisionRpc, {
      workspaceId, slug, decisionId: "d-rpc001", chosenOptionId: "overview",
    });
    expect(resolved.decision).toMatchObject({ status: "resolved", chosenOptionId: "overview" });
    expect(resolved.workflow.decisions[0]!.status).toBe("resolved");
    await expect(call(resolveDecisionRpc, { workspaceId, slug, decisionId: "d-missing" })).rejects.toThrow(/DECISION_NOT_FOUND/);
  });
});

describe("design status and design library enrichment", () => {
  it("returns business state on design-status and computes needsDevSync from active implementation agents", async () => {
    const home = await tempDir("pn-status-");
    const designsRoot = path.join(home, "plugin-data", "paseo-project-notes", "designs");
    const itemId = "22222222-2222-4222-8222-222222222222";
    const key = `note-${itemId}`;
    const statusDir = path.join(designsRoot, key, "checkout");
    await mkdir(statusDir, { recursive: true });
    await writeFile(path.join(statusDir, "design.json"), JSON.stringify(manifestOf()));
    await writeFile(path.join(statusDir, "home.html"), PAGE);
    await writeFile(path.join(statusDir, "workflow.json"), JSON.stringify({
      version: 1,
      state: "approved",
      activeBaseline: "v1.1",
      workingVersion: "v1.1",
      pendingChanges: [],
      baselines: [{ version: "v1.1", commit: "abcdef123456", approvedAt: "2026-12-19T00:00:00.000Z", changes: [], syncedAgentIds: [] }],
      decisions: [decision("d-open002")],
      updatedAt: "2026-12-19T00:00:00.000Z",
    }));
    await writeFile(path.join(statusDir, "reports.json"), JSON.stringify({
      version: 1,
      reports: [{ id: "r-stat01", title: "调研", kind: "research", format: "markdown", file: "reports/r-stat01.md", createdBy: "agent", createdAt: "2026-12-19T00:00:00.000Z", updatedAt: "2026-12-19T00:00:00.000Z" }],
    }));
    await writeFile(path.join(statusDir, "comments.json"), JSON.stringify({
      version: 1, nextNumber: 2, comments: [
        { id: "c-aaaa11", number: 1, body: "待处理", anchor: { artboardId: "home", path: "body", tag: "body", text: "", html: "", rect: { x: 0, y: 0, width: 1, height: 1 } }, status: "pending", createdAt: 1 },
      ],
    }));

    let launchRecords: Array<{ itemId: string; agentId: string; workflowStage?: string; archivedAt?: string | null; stage?: string; bound?: boolean }> = [
      { itemId, agentId: "agent-design", workflowStage: "design", stage: "started", archivedAt: null },
      { itemId, agentId: "agent-dev", workflowStage: "implement", stage: "started", archivedAt: null },
    ];
    const service = new DesignStatusService({
      root: () => designsRoot,
      noteLaunchRecords: async () => launchRecords,
    });
    const pending = await service.status([itemId, "tel-unknown"]);
    expect(pending[itemId]).toMatchObject({
      branch: null,
      commit: expect.stringMatching(/^[0-9a-f]{12}$/),
      updatedAt: expect.any(String),
      key,
      slug: "checkout",
      title: "结算页改版",
      lifecycleState: "approved",
      activeBaseline: "v1.1",
      workingVersion: "v1.1",
      openDecisions: 1,
      openComments: 1,
      reportCount: 1,
      needsDevSync: true,
      reports: [{ id: "r-stat01", title: "调研", kind: "research" }],
    });
    expect(pending["tel-unknown"]).toBeNull();

    await writeFile(path.join(statusDir, "workflow.json"), JSON.stringify({
      version: 1,
      state: "approved",
      activeBaseline: "v1.1",
      workingVersion: "v1.1",
      pendingChanges: [],
      baselines: [{ version: "v1.1", commit: "abcdef123456", approvedAt: "2026-12-19T00:00:00.000Z", changes: [], syncedAgentIds: ["agent-dev"] }],
      decisions: [],
      updatedAt: "2026-12-19T00:00:00.000Z",
    }));
    launchRecords = [{ itemId, agentId: "agent-dev", workflowStage: "implement", stage: "started", archivedAt: null }];
    expect((await service.status([itemId]))[itemId]!.needsDevSync).toBe(false);
  });

  it("filters design library list and aggregates attached reports", async () => {
    const base = await tempDir("pn-library-list-");
    const previousHome = process.env.PASEO_HOME;
    const previousRepo = process.env.PASEO_DESIGN_REPO;
    process.env.PASEO_HOME = base;
    delete process.env.PASEO_DESIGN_REPO;
    let stop: (() => Promise<void>) | undefined;
    try {
      const library = new DesignLibrary(designLibraryRoot());
      const itemId = "33333333-3333-4333-8333-333333333333";
      const source = path.join(base, "source");
      await mkdir(source, { recursive: true });
      await writeFile(path.join(source, "design.json"), JSON.stringify(manifestOf()));
      await writeFile(path.join(source, "home.html"), PAGE);
      await writeFile(path.join(source, "workflow.json"), JSON.stringify({
        version: 1, state: "in_review", activeBaseline: null, workingVersion: "v1.0", pendingChanges: [],
        baselines: [], decisions: [decision("d-list01")], updatedAt: "2026-12-19T00:00:00.000Z",
      }));
      await mkdir(path.join(source, "reports"), { recursive: true });
      await writeFile(path.join(source, "reports", "r-list01.md"), "# 调研");
      await writeFile(path.join(source, "reports.json"), JSON.stringify({
        version: 1,
        reports: [{ id: "r-list01", title: "前期调研", kind: "research", format: "markdown", file: "reports/r-list01.md", summary: "现状", createdBy: "agent", createdAt: "2026-12-19T00:00:00.000Z", updatedAt: "2026-12-19T00:00:00.000Z" }],
      }));
      await library.snapshotDesign({ key: `note-${itemId}`, slug: "checkout", sourceDir: source, title: "结算页改版" });

      const legacyReport = path.join(base, "legacy-report");
      await mkdir(legacyReport, { recursive: true });
      await writeFile(path.join(legacyReport, "design.json"), JSON.stringify({ version: 1, title: "旧汇报", kind: "report", artboards: [{ id: "r", title: "汇报", file: "r.html", width: 1440 }] }));
      await writeFile(path.join(legacyReport, "r.html"), PAGE);
      await library.snapshotDesign({ key: "reports", slug: "legacy-report", sourceDir: legacyReport, title: "旧汇报" });

      const handlers = new Map<string, { contract: { input: { parse(value: unknown): unknown }; output: { parse(value: unknown): unknown } }; handler: (input: unknown, context: unknown) => Promise<unknown> }>();
      const server = {
        handle: (contract: { name: string; input: { parse(value: unknown): unknown }; output: { parse(value: unknown): unknown } }, handler: (input: unknown, context: unknown) => Promise<unknown>) => {
          handlers.set(contract.name, { contract, handler });
        },
        on() {},
        before() {},
        addHook() { return () => undefined; },
        registerSettings() { return { read: async () => ({ status: "ready", values: { language: "zh-CN" } }), subscribe: () => () => undefined }; },
        registerProvider() {},
      };
      const paseo = {
        workspaces: { list: vi.fn(async () => ({ entries: [], pageInfo: { nextCursor: null, hasMore: false } })) },
        agents: { list: vi.fn(async () => ({ entries: [], pageInfo: { nextCursor: null, hasMore: false } })) },
      };
      stop = contribute(server as never);
      const call = async (input: unknown) => {
        const entry = handlers.get(designLibraryListRpc.name)!;
        const parsed = entry.contract.input.parse(input);
        return entry.contract.output.parse(await entry.handler(parsed, { paseo })) as {
          designs: Array<{ key: string; slug: string; kind?: string; lifecycleState?: string; openDecisions?: number; reportCount?: number }>;
          folders?: unknown[];
          attachedReports?: Array<{ id: string; designKey: string; designSlug: string; designTitle: string; noteId?: string }>;
        };
      };

      const all = await call({});
      expect(all.designs.map((design) => `${design.key}/${design.slug}`).sort()).toEqual([`note-${itemId}/checkout`, "reports/legacy-report"]);
      const main = all.designs.find((design) => design.slug === "checkout")!;
      expect(main).toMatchObject({ lifecycleState: "in_review", openDecisions: 1, reportCount: 1 });
      expect(all.attachedReports).toEqual([expect.objectContaining({ id: "r-list01", designKey: `note-${itemId}`, designSlug: "checkout", designTitle: "结算页改版", noteId: itemId })]);

      const designsOnly = await call({ filter: "designs" });
      expect(designsOnly.designs.map((design) => design.slug)).toEqual(["checkout"]);
      const reportsOnly = await call({ filter: "reports" });
      expect(reportsOnly.designs.map((design) => design.slug)).toEqual(["legacy-report"]);
      expect(reportsOnly.attachedReports).toHaveLength(1);
    } finally {
      await stop?.();
      if (previousHome === undefined) delete process.env.PASEO_HOME; else process.env.PASEO_HOME = previousHome;
      if (previousRepo === undefined) delete process.env.PASEO_DESIGN_REPO; else process.env.PASEO_DESIGN_REPO = previousRepo;
    }
  });

  it("captures per-round revision snapshots on resolve/review, prunes old snapshots, and serves them read-only via getDesign", async () => {
    const prevHome = process.env.PASEO_HOME;
    const home = await tempDir("pn-revisions-");
    process.env.PASEO_HOME = home;
    const dataRoot = path.join(home, "plugin-data", "paseo-project-notes");
    await mkdir(dataRoot, { recursive: true });
    const boards = new BoardStore(path.join(dataRoot, "boards"));
    const links = new LinkStore({ file: path.join(dataRoot, "links.json") });
    try {
      const root = path.join(home, "workspace");
      await mkdir(root, { recursive: true });
      const dir = await seedDesign(root, "checkout");
      const anchor = {
        artboardId: "home",
        dcId: "title",
        path: "body > main > h1",
        tag: "h1",
        text: "首页标题",
        html: "<h1>首页标题</h1>",
        rect: { x: 0, y: 0, width: 120, height: 32 },
      };

      const t1 = Date.parse("2026-12-22T09:00:00.000Z");
      const t2 = Date.parse("2026-12-22T09:10:00.000Z");
      const c1 = await store.addComment(root, "checkout", "把标题改成「第一轮新版」", anchor, t1);
      const c2 = await store.addComment(root, "checkout", "把标题改成「第二轮终版」", anchor, t2);

      // Round 1 edit + resolve via modern design_mutate(resolve_comments) automatically captures a snapshot.
      await writeFile(path.join(dir, "home.html"), PAGE.replace("首页标题", "第一轮新版"));
      let clock = t1 + 30_000;
      const tools = createAdminTools({ boards, links, now: () => clock });
      const mutateTool = tools.find((tool) => tool.name === "design_mutate")!;
      const transitionTool = tools.find((tool) => tool.name === "design_transition")!;
      const toolCtx = { agent: { id: "agent-1", cwd: root, workspaceId: null }, paseo: {} } as never;

      const versionBeforeSnapshot = await store.designVersion(root, "checkout");
      const r1Res = await mutateTool.execute({ op: "resolve_comments", designId: "checkout", resolutions: [{ comment: c1.number, note: "标题已改为第一轮新版" }] }, toolCtx);
      expect(r1Res.isError).toBeFalsy();
      const rev1Id = (r1Res.structuredContent as { revisionId?: string }).revisionId!;
      expect(rev1Id).toMatch(/^r-\d{8}-\d{6}-[a-f0-9]{4}$/);

      // Subsequent submitReview without HTML edits deduplicates and does not create a duplicate revision folder.
      clock += 10_000;
      const reviewRes = await transitionTool.execute({ designId: "checkout", action: "submit_review" }, toolCtx);
      expect(reviewRes.isError).toBeFalsy();
      expect((await listRevisionSnapshots(dir)).map((r) => r.id)).toEqual([rev1Id]);

      // Revisions directory is excluded from designVersion hashing and zip export.
      const versionAfterSnap = await store.designVersion(root, "checkout");
      expect(versionAfterSnap).not.toBe(versionBeforeSnapshot); // comments.json & workflow.json changed, but re-snapshotting same files must not change version:
      await captureRevisionSnapshot(dir, { trigger: "manual", now: clock + 20_000 });
      expect(await store.designVersion(root, "checkout")).toBe(versionAfterSnap);

      // Round 2 edit + resolve captures a second distinct snapshot.
      await writeFile(path.join(dir, "home.html"), PAGE.replace("首页标题", "第二轮终版"));
      clock = t2 + 30_000;
      const r2Res = await mutateTool.execute({ op: "resolve_comments", designId: "checkout", resolutions: [{ comment: c2.number, note: "标题已改为第二轮终版" }] }, toolCtx);
      expect(r2Res.isError).toBeFalsy();
      const rev2Id = (r2Res.structuredContent as { revisionId?: string }).revisionId!;
      expect(rev2Id).not.toBe(rev1Id);

      // Path traversal is rejected strictly.
      expect(await resolveRevisionSnapshotDir(dir, "../baselines")).toBeNull();
      expect(await resolveRevisionSnapshotDir(dir, rev1Id)).toBe(path.join(dir, "revisions", rev1Id));

      // getDesign({ baselineVersion: rev1Id }) returns the historical round-1 HTML while live view returns round-2 HTML.
      const rpcHandlers = new Map<string, (input: unknown, context: unknown) => Promise<unknown>>();
      const mockServer = {
        handle: (contract: { name: string }, handler: (input: unknown, context: unknown) => Promise<unknown>) => {
          rpcHandlers.set(contract.name, handler);
        },
      };
      const mockPaseo = { workspaces: { ref: () => ({ refresh: async () => undefined, directory: root }) } };
      registerHandlers(mockServer as never, () => clock);
      const getHandler = rpcHandlers.get(getDesign.name)!;

      const liveView = (await getHandler({ workspaceId: "wks-1", slug: "checkout" }, { paseo: mockPaseo })) as {
        artboards: Array<{ id: string; html: string | null }>;
        comments: Array<{ status: string; number: number; resolution?: string; resolvedAt?: number; createdAt: number; id: string; body: string; anchor: typeof anchor }>;
        revisions: Array<{ id: string; commentNumbers: number[]; createdAt: string; commit: string; trigger: "resolve" | "review" | "manual" }>;
      };
      expect(liveView.artboards[0]!.html).toContain("第二轮终版");
      expect(liveView.revisions.map((r) => r.id)).toContain(rev1Id);
      expect(liveView.revisions.map((r) => r.id)).toContain(rev2Id);

      const rev1View = (await getHandler({ workspaceId: "wks-1", slug: "checkout", baselineVersion: rev1Id }, { paseo: mockPaseo })) as {
        artboards: Array<{ id: string; html: string | null }>;
      };
      expect(rev1View.artboards[0]!.html).toContain("第一轮新版");
      expect(rev1View.artboards[0]!.html).not.toContain("第二轮终版");

      // groupRevisionRounds groups resolved comments with their backing snapshots, newest first.
      const rounds = groupRevisionRounds(liveView.comments as never, liveView.revisions);
      expect(rounds[0]!.snapshot?.id).toBe(rev2Id);
      expect(rounds[0]!.comments.map((c) => c.number)).toEqual([2]);
      const round1 = rounds.find((r) => r.snapshot?.id === rev1Id)!;
      expect(round1.comments.map((c) => c.number)).toEqual([1]);

      // Pruning respects maxKeep.
      for (let i = 0; i < 4; i += 1) {
        await writeFile(path.join(dir, "home.html"), PAGE.replace("首页标题", `第${i + 3}轮`));
        await captureRevisionSnapshot(dir, { trigger: "manual", now: clock + (i + 1) * 60_000, maxKeep: 3 });
      }
      expect(await listRevisionSnapshots(dir)).toHaveLength(3);
    } finally {
      boards.close();
      closeUnifiedDb(dataRoot);
      if (prevHome === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = prevHome;
    }
  });
});
