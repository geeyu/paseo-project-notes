import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { BoardStore } from "../server/store";
import { DashboardService } from "../server/dashboard";
import { searchIndexed, searchText } from "../client/search";
import type { BoardItem } from "../shared/board";
import { buildSharePayload } from "../shared/design-share/payload";
import type { ExportSnapshot, ReportDesign } from "../shared/report-schema";

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("performance optimization regression guards", () => {
  it("keeps SQLite schema v2 partial trash/parent indexes, indexed descendant/prefix plans, and 1:1 FTS5 rowid alignment", async () => {
    const dir = makeTempDir("pn-perf-sqlite-");
    const store = new BoardStore(join(dir, "boards"));
    try {
      const parent = await store.write({
        projectId: "__inbox__",
        requestId: "perf-parent-0001",
        operation: {
          type: "create",
          fields: {
            kind: "task",
            title: "父任务性能测试",
            body: "包含很长的正文内容。" + "细节说明。".repeat(80) + " 特殊暗号：QUANTUM_TOKEN_99",
            status: "doing",
            priority: "normal",
            pinned: false,
          },
        },
      });
      await store.write({
        projectId: "__inbox__",
        requestId: "perf-child-0001",
        operation: {
          type: "create",
          fields: {
            kind: "task",
            title: "子任务性能测试",
            body: "子任务描述",
            status: "todo",
            priority: "normal",
            pinned: false,
            parentId: parent.itemId,
          },
        },
      });
      // Metadata-only update must keep FTS5 aligned without losing searchable body.
      await store.write({
        projectId: "__inbox__",
        requestId: "perf-status-0001",
        operation: {
          type: "update",
          id: parent.itemId,
          expectedRevision: 1,
          fields: { status: "done" },
        },
      });

      const db = new DatabaseSync(join(dir, "boards", "boards.sqlite"), { readOnly: true });
      try {
        const version = db.prepare("PRAGMA user_version").get() as { user_version: number };
        expect(version.user_version).toBe(2);

        const indexes = db
          .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'tasks'")
          .all() as Array<{ name: string; sql: string | null }>;
        const indexByName = new Map(indexes.map(i => [i.name, i.sql ?? ""]));
        expect(indexByName.has("idx_tasks_deleted")).toBe(true);
        expect(indexByName.get("idx_tasks_deleted")).toContain("WHERE deleted_at IS NOT NULL");
        expect(indexByName.has("idx_tasks_parent")).toBe(true);
        expect(indexByName.get("idx_tasks_parent")).toContain("WHERE deleted_at IS NULL");

        const descPlan = db
          .prepare("EXPLAIN QUERY PLAN SELECT id, title FROM tasks WHERE deleted_at IS NULL AND parent_id IN (?)")
          .all(parent.itemId) as Array<{ detail: string }>;
        expect(descPlan.map(r => r.detail).join(" ")).toContain("idx_tasks_parent");

        const prefixPlan = db
          .prepare("EXPLAIN QUERY PLAN SELECT board_id, id FROM tasks WHERE id >= ? AND id < ?")
          .all(parent.itemId.slice(0, 8), `${parent.itemId.slice(0, 7)}z`) as Array<{ detail: string }>;
        const prefixDetail = prefixPlan.map(r => r.detail).join(" ");
        expect(prefixDetail).toContain("SEARCH tasks USING");
        expect(prefixDetail).not.toContain("SCAN tasks");

        const misaligned = db
          .prepare("SELECT count(*) as n FROM tasks t LEFT JOIN tasks_fts f ON f.rowid = t.rowid WHERE t.deleted_at IS NULL AND f.rowid IS NULL")
          .get() as { n: number };
        expect(misaligned.n).toBe(0);
      } finally {
        db.close();
      }

      // FTS5 search finds token buried deep beyond 240-char summary cutoff.
      const hits = await store.searchItems({
        query: "QUANTUM_TOKEN_99",
        eligibleProjectIds: ["__inbox__"],
        promptsOnly: false,
        projectNames: new Map([["__inbox__", "未归属项目"]]),
        fallbackProjectName: "未归属项目",
      });
      expect(hits.matches.map(h => h.item.id)).toContain(parent.itemId);
    } finally {
      store.close();
    }
  });

  it("serves compact summary dashboard projections (>65% smaller) and fast unchanged header checks", async () => {
    const dir = makeTempDir("pn-perf-dash-");
    const store = new BoardStore(join(dir, "boards"));
    try {
      const longBody = "第一行核心摘要。\n" + "这是一段用于测试摘要裁剪的超长需求说明与接口契约。".repeat(40);
      for (let i = 0; i < 30; i += 1) {
        const res = await store.write({
          projectId: "__inbox__",
          requestId: `perf-dash-seed-${String(i).padStart(4, "0")}`,
          operation: {
            type: "create",
            fields: {
              kind: "task",
              title: `性能压测任务 ${i}`,
              body: longBody,
              status: i < 5 ? "doing" : "done",
              priority: "normal",
              pinned: false,
            },
          },
        });
        if (i >= 25) {
          await store.write({
            projectId: "__inbox__",
            requestId: `perf-dash-del-${String(i).padStart(4, "0")}`,
            operation: { type: "delete", id: res.itemId, expectedRevision: 1 },
          });
        }
      }

      const fakeProjects = { list: async () => [] } as never;
      const dash = new DashboardService(store, fakeProjects);
      const full = await dash.read({} as never, undefined, undefined, { projection: "full", includeTrash: true });
      const summary = await dash.read({} as never, undefined, undefined, { projection: "summary", includeTrash: false });
      if (full.unchanged || summary.unchanged) throw new Error("expected dashboard payload");

      const fullBytes = Buffer.byteLength(JSON.stringify(full), "utf8");
      const summaryBytes = Buffer.byteLength(JSON.stringify(summary), "utf8");
      expect(summaryBytes).toBeLessThan(fullBytes * 0.35);
      expect(summary.boards[0]!.items).toHaveLength(25);
      expect(summary.boards[0]!.trashCount).toBe(5);
      expect(summary.boards[0]!.items[0]!.bodyTruncated).toBe(true);
      expect(summary.boards[0]!.items[0]!.hasBody).toBe(true);
      expect(summary.boards[0]!.items[0]!.body.length).toBeLessThanOrEqual(245);

      // Same revision hits two-stage header check immediately.
      const unchanged = await dash.read({} as never, summary.revision, undefined, { projection: "summary", includeTrash: false });
      expect(unchanged).toEqual({ unchanged: true, revision: summary.revision });
    } finally {
      store.close();
    }
  });

  it("matches exact multi-term and typo-tolerant queries with the zero-dependency pure TS search engine", () => {
    const now = "2026-12-29T00:00:00.000Z";
    const mk = (id: string, title: string, body: string, tags: string[] = []): BoardItem => ({
      id, projectId: "__inbox__", kind: "task", title, body, status: "todo", priority: "normal", pinned: false,
      tags, due: null, source: null, parentId: null, poolId: null, repoId: null, workType: "requirement",
      completedAt: null, revision: 1, createdAt: now, updatedAt: now, deletedAt: null,
    });
    const items = [
      mk("1", "Checkout retry architecture", "Handle exponential backoff on 503", ["payments"]),
      mk("2", "登录页弱网重试优化", "弱网超时 15 秒提示与一键重试", ["移动端"]),
      mk("3", "Weekly standup notes", "Team sync summary", []),
    ];
    const indexed = items.map(item => ({ item, text: searchText(item) }));

    expect(searchIndexed(indexed, "checkout 503").map(i => i.id)).toEqual(["1"]);
    expect(searchIndexed(indexed, "弱网 重试").map(i => i.id)).toEqual(["2"]);
    // Typo tolerance without fuse.js
    expect(searchIndexed(indexed, "chekcput").map(i => i.id)).toEqual(["1"]);
    expect(searchIndexed(indexed, "zzzznotfound")).toEqual([]);
  });

  it("pre-renders sanitized report.contentHtml on the server for share payloads", () => {
    const design: ReportDesign = {
      key: "note-perf",
      slug: "perf-review",
      title: "性能评审",
      kind: "prototype",
      snapshotPath: "designs/note-perf/perf-review",
      artboards: [{ id: "home", title: "首页", file: "home.html", width: 1440, height: 900 }],
      comments: [],
      reports: [{
        id: "r-1",
        title: "压测报告",
        kind: "verify",
        format: "markdown",
        content: "# 结论\n\n- **提速 56×**\n<script>alert(1)</script>",
        file: "reports/r-1.md",
      }],
    };
    const snapshot: ExportSnapshot = {
      version: 1,
      id: "exp-perf-1",
      title: "性能评审",
      scope: "design",
      generatedAt: "2026-12-29T00:00:00.000Z",
      snapshotAt: "2026-12-29T00:00:00.000Z",
      include: { notes: false, designs: true, comments: false, spacePages: false, launches: false },
      notes: [],
      designs: [design],
    };
    const payload = buildSharePayload(snapshot, design, { lang: "zh-CN" });
    const html = payload.shareData.reports[0]?.contentHtml ?? "";
    expect(html).toContain("<h1>结论</h1>");
    expect(html).toContain("<strong>提速 56×</strong>");
    expect(html).not.toContain("<script>");
  });
});
