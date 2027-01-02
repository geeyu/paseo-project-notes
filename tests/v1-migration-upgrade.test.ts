import { mkdtempSync, rmSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { SCHEMA_V2_SQL, SQLITE_SCHEMA_VERSION } from "../server/db/schema-v2";
import { runDataDoctor } from "../server/doctor";
import { EntityNodeProjection } from "../server/projections/entity-node-projection";
import { PortfolioViewsService } from "../server/projections/portfolio-views";
import { closeUnifiedDb, openUnifiedDb } from "../server/unified-db";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    const dbFile = path.join(dir, "plugin-data", "paseo-project-notes", "boards", "boards.sqlite");
    closeUnifiedDb(dbFile);
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("v1.0 Cross-Version Zero-Failure Migration Suite", () => {
  it("upgrades pre-v0.25/v0.26 databases with retired design_records columns and missing v1.0 tables with 0 data loss and 100% lock preservation", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "pn-v1-upgrade-"));
    dirs.push(dir);
    const env = { ...process.env, PASEO_HOME: dir };
    const dataRoot = path.join(dir, "plugin-data", "paseo-project-notes");
    const boardsDir = path.join(dataRoot, "boards");
    const designsRoot = path.join(dataRoot, "designs");
    const dbPath = path.join(boardsDir, "boards.sqlite");
    await mkdir(boardsDir, { recursive: true });
    await mkdir(path.join(designsRoot, "dsn-legacy01", "legacy-spec"), { recursive: true });

    // Seed a legacy v0.24/v0.25 disk design with userLockedState=true and a human-resolved decision.
    await writeFile(
      path.join(designsRoot, "dsn-legacy01", "legacy-spec", "design.json"),
      JSON.stringify({
        version: 1,
        title: "Legacy Architecture Spec",
        kind: "one-pager",
        archetype: "spec",
        artboards: [{ id: "main", title: "Main", file: "main.html", width: 1440 }],
      }),
      "utf8",
    );
    await writeFile(
      path.join(designsRoot, "dsn-legacy01", "legacy-spec", "main.html"),
      "<!doctype html><html><body><h1>Legacy</h1></body></html>",
      "utf8",
    );
    await writeFile(
      path.join(designsRoot, "dsn-legacy01", "legacy-spec", "workflow.json"),
      JSON.stringify({
        version: 1,
        state: "approved",
        activeBaseline: "v1.0",
        workingVersion: "v1.0",
        userLockedState: true,
        pendingChanges: [],
        baselines: [{ version: "v1.0", commit: "deadbeef", approvedAt: "2026-12-01T00:00:00.000Z", changes: [], syncedAgentIds: [] }],
        decisions: [
          {
            id: "d-legacy1",
            title: "Keep SQLite + disk designs",
            blocking: true,
            options: [{ id: "keep", label: "Keep separated", recommended: true }],
            status: "resolved",
            chosenOptionId: "keep",
            actor: "user",
            createdAt: "2026-12-01T00:00:00.000Z",
            resolvedAt: "2026-12-01T01:00:00.000Z",
          },
        ],
        updatedAt: "2026-12-01T01:00:00.000Z",
      }),
      "utf8",
    );

    // Construct a historical v0.24 database: has retired columns on design_records, NO entity_index_meta, NO entities_fts, NO saved_views.
    const rawDb = new DatabaseSync(dbPath);
    rawDb.exec(SCHEMA_V2_SQL);
    rawDb.exec("DROP TABLE IF EXISTS saved_views;");
    rawDb.exec("DROP TABLE IF EXISTS entities_fts;");
    rawDb.exec("DROP TABLE IF EXISTS entity_index_meta;");
    rawDb.exec("DROP TABLE IF EXISTS design_records;");
    rawDb.exec(`
      CREATE TABLE design_records (
        id TEXT PRIMARY KEY,
        design_key TEXT NOT NULL,
        slug TEXT,
        pool_id TEXT,
        note_id TEXT,
        workflow_state TEXT,
        archived INTEGER,
        dismissed_needs_you_at TEXT,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX idx_design_records_key ON design_records(design_key);
      CREATE INDEX idx_design_records_pool ON design_records(pool_id);
    `);

    const now = "2026-12-10T00:00:00.000Z";
    rawDb.prepare("INSERT INTO projects (id, name, color, sort_order, repo_ids_json, created_at, updated_at) VALUES (?, ?, ?, 0, '[]', ?, ?)")
      .run("pool:legacy-app", "Legacy App", "blue", now, now);
    rawDb.prepare("INSERT INTO boards (project_id, revision, token, approx_bytes, updated_at) VALUES ('__inbox__', 1, 'tok', 100, ?)")
      .run(now);
    rawDb.prepare(
      `INSERT INTO tasks (
        id, board_id, position, kind, title, body, status, work_type, priority, pinned, pool_id,
        locked_fields_json, snapshot_json, revision, created_at, updated_at
      ) VALUES (?, '__inbox__', 0, 'task', ?, 'body', 'doing', 'requirement', 'high', 1, ?, ?, ?, 3, ?, ?)`,
    ).run(
      "11111111-1111-4111-8111-111111111111",
      "Human-locked legacy task",
      "pool:legacy-app",
      JSON.stringify(["status", "snapshot"]),
      JSON.stringify({ updatedAt: now, goal: "Preserve me", headCommit: "abc1111", source: "user" }),
      now,
      now,
    );
    rawDb.prepare(
      "INSERT INTO design_records (id, design_key, slug, pool_id, note_id, workflow_state, archived, dismissed_needs_you_at, updated_at) VALUES (?, ?, ?, ?, ?, 'approved', 0, NULL, ?)",
    ).run("dsn-legacy01/legacy-spec", "dsn-legacy01", "legacy-spec", "pool:legacy-app", "11111111-1111-4111-8111-111111111111", now);
    rawDb.exec(`PRAGMA user_version = ${SQLITE_SCHEMA_VERSION};`);
    rawDb.close();

    // Open with v1.0 runtime -> must upgrade seamlessly and idempotently!
    const db1 = openUnifiedDb(dataRoot, env);
    const tables = new Set(
      (db1.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map(r => r.name),
    );
    expect(tables.has("saved_views")).toBe(true);
    expect(tables.has("entity_index_meta")).toBe(true);
    expect(tables.has("entities_fts")).toBe(true);

    // Retired columns migrated cleanly to entity_links & stripped from design_records!
    const designCols = new Set(
      (db1.prepare("PRAGMA table_info(design_records)").all() as Array<{ name: string }>).map(r => r.name),
    );
    expect(designCols.has("pool_id")).toBe(false);
    expect(designCols.has("note_id")).toBe(false);
    expect(designCols.has("workflow_state")).toBe(false);

    // Backfilled links preserved!
    const migratedLinks = db1.prepare("SELECT relation, from_id, to_id FROM entity_links").all() as Array<{ relation: string; from_id: string; to_id: string }>;
    expect(migratedLinks.some(l => l.relation === "design_project" && l.to_id === "pool:legacy-app")).toBe(true);
    expect(migratedLinks.some(l => l.relation === "design_task" && l.to_id === "11111111-1111-4111-8111-111111111111")).toBe(true);

    // Locked task fields & snapshot preserved 100%.
    const taskRow = db1.prepare("SELECT locked_fields_json, snapshot_json, status FROM tasks WHERE id = ?").get("11111111-1111-4111-8111-111111111111") as {
      locked_fields_json: string;
      snapshot_json: string;
      status: string;
    };
    expect(JSON.parse(taskRow.locked_fields_json)).toEqual(["status", "snapshot"]);
    expect(JSON.parse(taskRow.snapshot_json).goal).toBe("Preserve me");
    expect(taskRow.status).toBe("doing");

    // Re-open idempotently + reconcile + portfolio + doctor 0 fail!
    closeUnifiedDb(dbPath);
    openUnifiedDb(dataRoot, env);

    const projection = new EntityNodeProjection({ dataRoot, designsRoot, env });
    const reconcile = await projection.reconcileConsistency();
    expect(reconcile.ok).toBe(true);
    expect(reconcile.issues).toEqual([]);
    expect(reconcile.ftsCount).toBeGreaterThanOrEqual(3); // task + design + decision

    const pv = new PortfolioViewsService({ entityNodeProjection: projection, dataRoot, designsRoot, env });
    const portfolio = await pv.buildPortfolioRollup();
    expect(portfolio.summary.totalProjects).toBe(1);
    expect(portfolio.projects[0]!.evidenceCount).toBeGreaterThanOrEqual(2); // baseline v1.0 + task snapshot

    const doctor = runDataDoctor(env);
    expect(doctor.passed).toBe(true);
    expect(doctor.summary.fail).toBe(0);
    expect(doctor.checks.find(c => c.id === "entity-fts-index-parity")?.status).toBe("pass");
    expect(doctor.checks.find(c => c.id === "design-records-schema-clean")?.status).toBe("pass");
  });
});
