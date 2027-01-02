import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { designWorkflowFileSchema } from "../shared/canvas/design";
import { INBOX_PROJECT_ID, isMachineNoiseSummary } from "../shared/schema";
import { pluginDataRoot } from "./store";
import { openUnifiedDb, unifiedDbPath } from "./unified-db";

export interface DoctorCheckResult {
  id: string;
  criterion: string;
  title: string;
  status: "pass" | "warn" | "fail";
  count: number;
  details: string[];
}

export interface DataDoctorReport {
  checkedAt: string;
  dataRoot: string;
  dbPath: string;
  dbExists: boolean;
  passed: boolean;
  summary: {
    pass: number;
    warn: number;
    fail: number;
  };
  stats: {
    activeTasks: number;
    subtasks: number;
    projects: number;
    taskSummaries: number;
    entityLinks: number;
    diskDesigns: number;
    designRecords: number;
  };
  checks: DoctorCheckResult[];
}

const GARBAGE_POOL_NAME_RE = /^wks_[a-z0-9_-]+$/i;
const EXPECTED_CURRENT_TABLES = new Set([
  "schema_meta",
  "boards",
  "tasks",
  "tasks_fts",
  "task_history",
  "task_summaries",
  "idempotency_receipts",
  "projects",
  "saved_filters",
  "entity_links",
  "workspaces",
  "workspace_events",
  "execution_runs",
  "prompts",
  "design_records",
  "design_folders",
  "deferred_messages",
  "deferred_receipts",
  "deferred_own_sends",
  "published_exports",
  "outbox_events",
  "domain_events",
  "entity_index_meta",
  "entities_fts",
  "saved_views",
]);

function scanDiskDesigns(designsRoot: string): Set<string> {
  const found = new Set<string>();
  if (!existsSync(designsRoot)) return found;
  for (const keyEntry of readdirSync(designsRoot, { withFileTypes: true })) {
    if (!keyEntry.isDirectory() || keyEntry.name.startsWith(".")) continue;
    const keyDir = path.join(designsRoot, keyEntry.name);
    for (const slugEntry of readdirSync(keyDir, { withFileTypes: true })) {
      if (!slugEntry.isDirectory() || slugEntry.name.startsWith(".")) continue;
      if (existsSync(path.join(keyDir, slugEntry.name, "design.json"))) {
        found.add(`${keyEntry.name}/${slugEntry.name}`);
      }
    }
  }
  return found;
}

function normalizeDoctorPoolId(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed && trimmed !== INBOX_PROJECT_ID ? trimmed : null;
}

const LEGACY_WORKFLOW_STATES = new Set(["implementing", "delivered", "revising"]);
const RETIRED_DESIGN_RECORD_COLUMNS = ["pool_id", "note_id", "workflow_state"] as const;

function inspectDiskWorkflowFile(
  designsRoot: string,
  key: string,
  slug: string,
): { error: string | null; legacyState: string | null } {
  const wfFile = path.join(designsRoot, key, slug, "workflow.json");
  if (!existsSync(wfFile)) return { error: null, legacyState: null };
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(readFileSync(wfFile, "utf8"));
  } catch (error) {
    return { error: `invalid JSON (${error instanceof Error ? error.message : String(error)})`, legacyState: null };
  }
  const rawState =
    parsedJson && typeof parsedJson === "object" && !Array.isArray(parsedJson)
      ? (parsedJson as { state?: unknown }).state
      : undefined;
  const legacyState = typeof rawState === "string" && LEGACY_WORKFLOW_STATES.has(rawState) ? rawState : null;
  const checked = designWorkflowFileSchema.safeParse(parsedJson);
  if (!checked.success) {
    const issue = checked.error.issues[0];
    const where = issue?.path?.length ? `${issue.path.join(".")}: ` : "";
    return { error: `invalid schema (${where}${issue?.message ?? "validation failed"})`, legacyState };
  }
  return { error: null, legacyState };
}

/**
 * Read-only SQLite + design-library invariant auditor (`notes doctor`).
 * Verifies AC-D1~D4, AC-T1, AC-G1~G2 without mutating user data.
 */
export function runDataDoctor(env: Record<string, string | undefined> = process.env): DataDoctorReport {
  const checkedAt = new Date().toISOString();
  const dataRoot = pluginDataRoot(env);
  const dbPath = unifiedDbPath(dataRoot, env);
  const dbExists = existsSync(dbPath);
  const designsRoot = path.join(dataRoot, "designs");
  const diskDesigns = scanDiskDesigns(designsRoot);

  if (!dbExists) {
    const emptyCheck: DoctorCheckResult = {
      id: "db-exists",
      criterion: "AC-D1",
      title: "SQLite database presence",
      status: "pass",
      count: 0,
      details: ["Database not initialized yet (clean empty workspace)"],
    };
    return {
      checkedAt,
      dataRoot,
      dbPath,
      dbExists: false,
      passed: true,
      summary: { pass: 1, warn: 0, fail: 0 },
      stats: {
        activeTasks: 0,
        subtasks: 0,
        projects: 0,
        taskSummaries: 0,
        entityLinks: 0,
        diskDesigns: diskDesigns.size,
        designRecords: 0,
      },
      checks: [emptyCheck],
    };
  }

  const db = openUnifiedDb(dataRoot, env, { readOnly: true });
  try {
    const tables = new Set(
      (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map(
        (r) => r.name,
      ),
    );

  const tasks = tables.has("tasks")
    ? (db
        .prepare("SELECT id, parent_id, title, auto_summary, status, pool_id FROM tasks WHERE deleted_at IS NULL")
        .all() as Array<{
        id: string;
        parent_id: string | null;
        title: string;
        auto_summary: string | null;
        status: string;
        pool_id: string | null;
      }>)
    : [];
  const taskById = new Map(tasks.map((t) => [t.id, t]));

  // AC-D4: task tree acyclicity and zero orphan parent pointers
  const orphanParents: string[] = [];
  const cycles: string[] = [];
  for (const task of tasks) {
    if (!task.parent_id) continue;
    if (!taskById.has(task.parent_id)) {
      orphanParents.push(`${task.id.slice(0, 8)} -> missing parent ${task.parent_id.slice(0, 8)}`);
      continue;
    }
    const seen = new Set<string>([task.id]);
    let cur: string | null = task.parent_id;
    while (cur) {
      if (seen.has(cur)) {
        cycles.push(`${task.id.slice(0, 8)} forms cycle at ${cur.slice(0, 8)}`);
        break;
      }
      seen.add(cur);
      cur = taskById.get(cur)?.parent_id ?? null;
    }
  }

  // AC-D3: no auto-generated wks_* garbage project pools
  const projects = tables.has("projects")
    ? (db.prepare("SELECT id, name FROM projects").all() as Array<{ id: string; name: string }>)
    : [];
  const projectIds = new Set(projects.map((p) => p.id));
  const garbagePools = projects
    .filter((p) => GARBAGE_POOL_NAME_RE.test(p.name.trim()))
    .map((p) => `${p.id} (${p.name})`);

  // AC-D1: tasks.pool_id referencing deleted/missing project pools (excluding null & inbox)
  const danglingTaskPools: string[] = [];
  for (const task of tasks) {
    const taskPool = normalizeDoctorPoolId(task.pool_id);
    if (taskPool && !projectIds.has(taskPool)) {
      danglingTaskPools.push(`task:${task.id.slice(0, 8)} -> missing project ${taskPool}`);
    }
  }

  // AC-T1: machine-noise summaries audit
  const noisySummaries: string[] = [];
  let taskSummariesCount = 0;
  if (tables.has("task_summaries")) {
    const summaryRows = db
      .prepare("SELECT id, task_id, summary FROM task_summaries")
      .all() as Array<{ id: string; task_id: string; summary: string }>;
    taskSummariesCount = summaryRows.length;
    for (const row of summaryRows) {
      if (isMachineNoiseSummary(row.summary)) {
        noisySummaries.push(`summary:${row.id} on task ${row.task_id.slice(0, 8)}`);
      }
    }
  }
  for (const task of tasks) {
    if (task.auto_summary && task.auto_summary.trim() && isMachineNoiseSummary(task.auto_summary)) {
      noisySummaries.push(`task:${task.id.slice(0, 8)} auto_summary="${task.auto_summary.slice(0, 48)}"`);
    }
  }

  // AC-D2: design_records vs disk designs drift (both DB -> disk ghost records and disk -> DB orphan folders)
  const designRecords = tables.has("design_records")
    ? (db
        .prepare("SELECT id, design_key, slug, archived FROM design_records")
        .all() as Array<{
        id: string;
        design_key: string;
        slug: string | null;
        archived: number | null;
      }>)
    : [];
  const indexedDesignRefs = new Set<string>();
  const ghostDesignRecords: string[] = [];
  for (const rec of designRecords) {
    if (!rec.slug) continue; // folder-level entry
    const ref = `${rec.design_key}/${rec.slug}`;
    indexedDesignRefs.add(ref);
    if (!diskDesigns.has(ref)) {
      ghostDesignRecords.push(`ghost db record: ${ref}`);
    }
  }
  const orphanDiskDesigns: string[] = [];
  const invalidWorkflows: string[] = [];
  const legacyWorkflowStates: string[] = [];
  for (const ref of diskDesigns) {
    if (ref.startsWith("reports/")) continue;
    if (!indexedDesignRefs.has(ref)) {
      orphanDiskDesigns.push(`unindexed disk design: ${ref}`);
    }
    const [key, slug] = ref.split("/");
    if (key && slug) {
      const inspected = inspectDiskWorkflowFile(designsRoot, key, slug);
      if (inspected.error) {
        invalidWorkflows.push(`${ref}: ${inspected.error}`);
      }
      if (inspected.legacyState) {
        legacyWorkflowStates.push(`${ref}: legacy state "${inspected.legacyState}"`);
      }
    }
  }
  const designDrift = [...ghostDesignRecords, ...orphanDiskDesigns];

  const retiredDesignRecordIssues: string[] = [];
  if (tables.has("design_records")) {
    const designCols = new Set(
      (db.prepare("PRAGMA table_info(design_records)").all() as Array<{ name: string }>).map((r) => r.name),
    );
    for (const col of RETIRED_DESIGN_RECORD_COLUMNS) {
      if (designCols.has(col)) retiredDesignRecordIssues.push(`retired column: design_records.${col}`);
    }
    const hasRetiredPoolIdx = Boolean(
      db
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_design_records_pool' LIMIT 1")
        .get(),
    );
    if (hasRetiredPoolIdx) retiredDesignRecordIssues.push("retired index: idx_design_records_pool");
  }

  // AC-D1/G2: entity_links dangling task/design/project edges & design_project SSOT pool validity
  const links = tables.has("entity_links")
    ? (db
        .prepare("SELECT id, relation, from_type, from_id, to_type, to_id FROM entity_links")
        .all() as Array<{
        id: string;
        relation: string;
        from_type: string;
        from_id: string;
        to_type: string;
        to_id: string;
      }>)
    : [];
  const allTaskIds = tables.has("tasks")
    ? new Set((db.prepare("SELECT id FROM tasks").all() as Array<{ id: string }>).map((r) => r.id))
    : new Set<string>();
  const seenDesignProjects = new Set<string>();
  const designPoolIssues: string[] = [];
  const danglingLinks: string[] = [];
  for (const edge of links) {
    if (edge.relation === "design_project") {
      if (edge.from_type !== "design" || !diskDesigns.has(edge.from_id)) {
        designPoolIssues.push(`${edge.from_id} -> missing disk design`);
      }
      const targetPool = normalizeDoctorPoolId(edge.to_id);
      if (edge.to_type !== "project" || !targetPool) {
        designPoolIssues.push(`${edge.from_id} -> invalid project pool "${edge.to_id}"`);
      } else if (!projectIds.has(targetPool)) {
        designPoolIssues.push(`${edge.from_id} -> missing project ${targetPool}`);
      }
      if (seenDesignProjects.has(edge.from_id)) {
        designPoolIssues.push(`${edge.from_id} -> duplicate design_project link`);
      } else {
        seenDesignProjects.add(edge.from_id);
      }
    }
    if (edge.to_type === "task" && !allTaskIds.has(edge.to_id)) {
      danglingLinks.push(`${edge.relation}: ${edge.from_id} -> missing task ${edge.to_id.slice(0, 8)}`);
    }
    if (edge.from_type === "design" && edge.from_id.includes("/") && !diskDesigns.has(edge.from_id)) {
      danglingLinks.push(`${edge.relation}: missing design ${edge.from_id}`);
    }
    if (edge.to_type === "project") {
      const targetPool = normalizeDoctorPoolId(edge.to_id);
      if (targetPool && !projectIds.has(targetPool)) {
        danglingLinks.push(`${edge.relation}: ${edge.from_id} -> missing project ${targetPool}`);
      }
    }
  }

  // AC-V26: Unified EntityNode FTS5 index parity (`entity_index_meta` <-> `entities_fts`)
  const entityFtsIssues: string[] = [];
  if (tables.has("entity_index_meta") && tables.has("entities_fts")) {
    const metaUids = new Set(
      (db.prepare("SELECT uid FROM entity_index_meta").all() as Array<{ uid: string }>).map(r => r.uid),
    );
    const ftsRows = db.prepare("SELECT uid FROM entities_fts").all() as Array<{ uid: string }>;
    const ftsUids = new Set(ftsRows.map(r => r.uid));
    if (ftsRows.length !== ftsUids.size) {
      entityFtsIssues.push(`duplicate entities_fts rows (${ftsRows.length} rows vs ${ftsUids.size} unique)`);
    }
    for (const uid of metaUids) {
      if (!ftsUids.has(uid)) entityFtsIssues.push(`missing entities_fts row for ${uid}`);
    }
    for (const uid of ftsUids) {
      if (!metaUids.has(uid)) entityFtsIssues.push(`orphan entities_fts row ${uid}`);
    }
  }

  // AC-E1: unexpected legacy tables check (ignore sqlite internal & fts5 shadow tables)
  const zombieTables = [...tables].filter(
    (name) => !EXPECTED_CURRENT_TABLES.has(name) && !name.startsWith("sqlite_") && !name.includes("_fts"),
  );

  const checks: DoctorCheckResult[] = [
    {
      id: "task-tree-integrity",
      criterion: "AC-D4",
      title: "Task tree acyclicity and zero orphan parents",
      status: cycles.length > 0 || orphanParents.length > 0 ? "fail" : "pass",
      count: cycles.length + orphanParents.length,
      details: [...cycles, ...orphanParents].slice(0, 20),
    },
    {
      id: "garbage-project-pools",
      criterion: "AC-D3",
      title: "Zero auto-created wks_* garbage project pools",
      status: garbagePools.length > 0 ? "fail" : "pass",
      count: garbagePools.length,
      details: garbagePools.slice(0, 20),
    },
    {
      id: "clean-task-summaries",
      criterion: "AC-T1",
      title: "Task summaries free of machine noise and guard errors",
      status: noisySummaries.length > 0 ? "fail" : "pass",
      count: noisySummaries.length,
      details: noisySummaries.slice(0, 20),
    },
    {
      id: "design-disk-consistency",
      criterion: "AC-D2",
      title: "Design metadata consistency against disk folders",
      status: ghostDesignRecords.length > 0 ? "fail" : orphanDiskDesigns.length > 0 ? "warn" : "pass",
      count: designDrift.length,
      details: designDrift.slice(0, 20),
    },
    {
      id: "design-state-consistency",
      criterion: "AC-D2",
      title: "Design workflow.json files are valid (disk SSOT)",
      status: invalidWorkflows.length > 0 ? "fail" : "pass",
      count: invalidWorkflows.length,
      details: invalidWorkflows.slice(0, 20),
    },
    {
      id: "design-pool-consistency",
      criterion: "AC-D2",
      title: "Design entity_links(design_project) points to valid project pools",
      status: designPoolIssues.length > 0 ? "fail" : "pass",
      count: designPoolIssues.length,
      details: designPoolIssues.slice(0, 20),
    },
    {
      id: "entity-links-integrity",
      criterion: "AC-D1",
      title: "Entity links free of dangling references",
      status: danglingLinks.length > 0 ? "fail" : "pass",
      count: danglingLinks.length,
      details: danglingLinks.slice(0, 20),
    },
    {
      id: "task-pool-integrity",
      criterion: "AC-D1",
      title: "Active tasks reference existing project pools",
      status: danglingTaskPools.length > 0 ? "fail" : "pass",
      count: danglingTaskPools.length,
      details: danglingTaskPools.slice(0, 20),
    },
    {
      id: "legacy-zombie-tables",
      criterion: "AC-E1",
      title: "Legacy obsolete tables cleanup",
      status: zombieTables.length > 0 ? "warn" : "pass",
      count: zombieTables.length,
      details: zombieTables.map((n) => `legacy table: ${n}`),
    },
    {
      id: "design-records-schema-clean",
      criterion: "AC-E1",
      title: "design_records table free of retired columns and dead indexes",
      status: retiredDesignRecordIssues.length > 0 ? "fail" : "pass",
      count: retiredDesignRecordIssues.length,
      details: retiredDesignRecordIssues,
    },
    {
      id: "design-legacy-workflow-states",
      criterion: "AC-G1",
      title: "Design workflow.json files converged on 3 canonical states",
      status: legacyWorkflowStates.length > 0 ? "warn" : "pass",
      count: legacyWorkflowStates.length,
      details: legacyWorkflowStates.slice(0, 20),
    },
    {
      id: "entity-fts-index-parity",
      criterion: "AC-V26",
      title: "Unified EntityNode FTS5 index matches entity_index_meta 1:1",
      status: entityFtsIssues.length > 0 ? "fail" : "pass",
      count: entityFtsIssues.length,
      details: entityFtsIssues.slice(0, 20),
    },
  ];

  const pass = checks.filter((c) => c.status === "pass").length;
  const warn = checks.filter((c) => c.status === "warn").length;
  const fail = checks.filter((c) => c.status === "fail").length;

  return {
    checkedAt,
    dataRoot,
    dbPath,
    dbExists: true,
    passed: fail === 0,
    summary: { pass, warn, fail },
    stats: {
      activeTasks: tasks.length,
      subtasks: tasks.filter((t) => Boolean(t.parent_id)).length,
      projects: projects.length,
      taskSummaries: taskSummariesCount,
      entityLinks: links.length,
      diskDesigns: diskDesigns.size,
      designRecords: designRecords.length,
    },
    checks,
  };
  } finally {
    db.close();
  }
}

export function formatDoctorReport(report: DataDoctorReport): string {
  const lines = [
    `Data Doctor (${report.passed ? "PASS" : "FAIL"}): pass=${report.summary.pass} warn=${report.summary.warn} fail=${report.summary.fail}`,
    `Stats: tasks=${report.stats.activeTasks} (subtasks=${report.stats.subtasks}), summaries=${report.stats.taskSummaries}, projects=${report.stats.projects}, designs=${report.stats.diskDesigns}, links=${report.stats.entityLinks}`,
  ];
  for (const check of report.checks) {
    lines.push(`- [${check.status.toUpperCase()}] ${check.criterion} ${check.title} (issues=${check.count})`);
    for (const detail of check.details.slice(0, 5)) {
      lines.push(`    · ${detail}`);
    }
  }
  return lines.join("\n");
}
