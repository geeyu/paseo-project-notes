import { randomBytes } from "node:crypto";
import { mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { z } from "zod";
import {
  isRawInternalId,
  resolveSpaceDisplayTitle,
  sanitizeDisplayTitle,
  shortEntityTag,
} from "../shared/display-labels";
import {
  exportRecordSchema, exportSnapshotSchema, formatShareUrl, isSafeRelativeFile, renderDesignPlayerHtml, renderReportIndexHtml,
  reportExportRequestSchema, reportNoteSchema, sanitizeLocalPaths,
  type ExportRecord, type ExportSnapshot, type ReportArtboard, type ReportAttachedReport, type ReportComment, type ReportDesign,
  type ReportExportRequest, type ReportExportRequestInput, type ReportLaunch, type ReportNote, type ReportOverview, type ReportStage,
  type ReportSpacePage, type ReportWorkflow,
} from "../shared/report";
import { artboardConnectionSchema, type ArtboardConnection } from "../shared/canvas/design";
import { injectDesignShareFrameScript, renderDemoRedirectHtml, renderDesignShareHtml } from "../shared/design-share-html";
import { currentLanguage } from "../shared/i18n";
import { designRef } from "../shared/links";
import { INBOX_PROJECT_ID, type BoardItem, type BoardSnapshot } from "../shared/schema";
import { t } from "../shared/text";
import { atomicWriteJson } from "./atomic-io";
import { assertSafeSegment, copyDesignTree, DesignLibrary, readDesignState, REPORT_LIBRARY_KEY } from "./design-library";
import { withFileLock } from "./file-lock";
import { LinkStore } from "./links";
import {
  ensureHubServer, listShareHostCandidates, readReportServerState, readShareConfig, selectReportHost, stopHubProcess,
  verifyReportServer, withHubLock,
} from "./report-server";
import { BoardStore, paseoHome, pluginDataRoot } from "./store";

/** A design file over this size is left out of an export bundle; a single copy will never bloat a share. */
export const EXPORT_DESIGN_MAX_FILE_BYTES = 16 * 1024 * 1024;
export const EXPORT_DESIGN_MAX_TOTAL_BYTES = 128 * 1024 * 1024;

export function reportRoot(env: Record<string, string | undefined> = process.env): string {
  return pluginDataRoot(env);
}

export function exportsDirectory(root: string): string {
  return path.join(root, "exports");
}

export function exportRecordsFile(root: string): string {
  return path.join(root, "exports.json");
}

/** Data supplied by the board loader; tests and future callers may inject their own. */
export interface ExportBoardData {
  title?: string;
  projects?: Array<{ id: string; name?: string }>;
  boards: BoardSnapshot[];
  /** Comments keyed by note id. */
  comments?: Record<string, ReportComment[]>;
}

export interface BuildExportDeps {
  root?: string;
  env?: Record<string, string | undefined>;
  now?: () => Date;
  library?: DesignLibrary;
  links?: LinkStore;
  loadBoard?: (request: ReportExportRequest) => Promise<ExportBoardData> | ExportBoardData;
  loadSpacePages?: (root: string) => Promise<ReportSpacePage[]>;
  loadLaunches?: (root: string) => Promise<ReportLaunch[]>;
  host?: string;
  port?: number;
  /** Optional stable 32-char hex shareId to reuse when updating an existing live design share in place. */
  shareId?: string;
}

export interface BuildExportResult {
  record: ExportRecord;
  dir: string;
  snapshot: ExportSnapshot;
  designSnapshot?: { key: string; slug: string; commit: string; previous: string | null; snapshotCreated: true };
}

const projectRowSchema = z.looseObject({
  projectId: z.string(),
  customName: z.string().nullable().optional(),
  displayName: z.string().nullable().optional(),
});

const taxonomyFileSchema = z.looseObject({
  pools: z.array(z.looseObject({
    id: z.string(),
    name: z.string().optional(),
  })).default([]),
});

function cleanEntityName(raw: string | null | undefined, maxLength = 200): string | null {
  return sanitizeDisplayTitle(raw, { allowPlaceholder: true, maxLength });
}

async function loadTaskTitlesByIds(
  root: string,
  ids: ReadonlySet<string>,
  deps: BuildExportDeps,
  request: ReportExportRequest,
): Promise<Map<string, string>> {
  const titles = new Map<string, string>();
  if (ids.size === 0) return titles;
  if (deps.loadBoard) {
    const data = await Promise.resolve(deps.loadBoard(request)).catch(() => null);
    if (data) {
      for (const board of data.boards) {
        for (const item of board.items) {
          if (!ids.has(item.id)) continue;
          const clean = sanitizeDisplayTitle(item.title, { allowPlaceholder: true, maxLength: 200 });
          if (clean) titles.set(item.id, clean);
        }
      }
    }
    return titles;
  }
  const store = new BoardStore(path.join(root, "boards"));
  try {
    const found = await store.getItemsByIds(ids, { includeDeleted: true }).catch(() => new Map());
    for (const [id, entry] of found) {
      const clean = sanitizeDisplayTitle(entry.item.title, { allowPlaceholder: true, maxLength: 200 });
      if (clean) titles.set(id, clean);
    }
  } finally {
    store.close();
  }
  return titles;
}

async function loadProjectNames(root: string): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  const paseo = path.resolve(root, "..", "..");
  const raw = await readFile(path.join(paseo, "projects", "projects.json"), "utf8").catch(() => null);
  if (!raw) return names;
  try {
    const parsed: unknown = JSON.parse(raw);
    const rows = z.array(projectRowSchema).safeParse(parsed);
    if (!rows.success) return names;
    for (const row of rows.data) {
      const name = cleanEntityName(row.customName ?? row.displayName);
      if (name) names.set(row.projectId, name);
    }
  } catch { /* a missing or edited project list only omits names */ }
  return names;
}

async function loadPoolNames(root: string): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  const raw = await readFile(path.join(root, "taxonomy.json"), "utf8").catch(() => null);
  if (!raw) return names;
  try {
    const parsed: unknown = JSON.parse(raw);
    const file = taxonomyFileSchema.safeParse(parsed);
    if (!file.success) return names;
    for (const pool of file.data.pools) {
      const name = cleanEntityName(pool.name);
      if (pool.id && name) names.set(pool.id, name);
    }
  } catch { /* a missing or edited taxonomy file only omits pool names */ }
  return names;
}

function resolveTaxonomyPoolName(
  poolId: string | null | undefined,
  poolNames: ReadonlyMap<string, string>,
  fallbackNames?: ReadonlyMap<string, string>,
): string | null {
  const id = typeof poolId === "string" ? poolId.trim() : "";
  if (!id || id === INBOX_PROJECT_ID || id === "__none__") return null;
  const direct = cleanEntityName(poolNames.get(id));
  if (direct) return direct;
  if (fallbackNames) {
    const fromFallback = cleanEntityName(fallbackNames.get(id));
    if (fromFallback) return fromFallback;
  }
  return null;
}

async function defaultLoadBoard(root: string): Promise<ExportBoardData> {
  const store = new BoardStore(path.join(root, "boards"));
  try {
    const [{ entries }, names] = await Promise.all([store.readEntries(), loadProjectNames(root)]);
    if (!names.has(INBOX_PROJECT_ID)) names.set(INBOX_PROJECT_ID, t("board.inbox"));
    return {
      boards: entries.map(entry => entry.snapshot),
      projects: [...names].map(([id, name]) => ({ id, name })),
    };
  } finally {
    store.close();
  }
}

const spacesFileSchema = z.looseObject({
  version: z.literal(1).optional(),
  entries: z.record(z.string(), z.looseObject({
    key: z.string().optional(),
    workspaceId: z.string().optional(),
    title: z.string().optional(),
    projectId: z.string().optional(),
    state: z.string().optional(),
    updatedAt: z.string().optional(),
  })),
});

const launchRowSchema = z.looseObject({
  launchId: z.string().optional(),
  projectId: z.string().optional(),
  itemId: z.string().nullable().optional(),
  workspaceId: z.string().nullable().optional(),
  spaceId: z.string().nullable().optional(),
  agentId: z.string().nullable().optional(),
  pageId: z.string().nullable().optional(),
  defId: z.string().nullable().optional(),
  workflowStage: z.string().nullable().optional(),
  stage: z.string().optional(),
  status: z.string().optional(),
  archivedAt: z.string().nullable().optional(),
  title: z.string().optional(),
  createdAt: z.string().optional(),
  at: z.string().optional(),
});

interface LaunchJournalRow {
  launchId: string;
  projectId?: string;
  itemId?: string;
  workspaceId?: string;
  spaceId?: string;
  agentId?: string;
  pageId?: string;
  defId?: string;
  workflowStage?: string;
  stage?: string;
  status?: string;
  archivedAt?: string;
  title?: string;
  createdAt?: string;
}

async function readLaunchJournals(root: string): Promise<LaunchJournalRow[]> {
  const folder = path.join(root, "launches");
  const entries = await readdir(folder, { withFileTypes: true }).catch(() => []);
  const jsonEntries = entries.filter(item => item.isFile() && item.name.endsWith(".json"));
  const withMtime = await Promise.all(
    jsonEntries.map(async entry => {
      const info = await stat(path.join(folder, entry.name)).catch(() => null);
      return { name: entry.name, mtimeMs: info?.mtimeMs ?? 0 };
    }),
  );
  // Keep the 200 most recently updated launch files, then iterate in stable name order.
  withMtime.sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));
  const selected = withMtime.slice(0, 200).sort((a, b) => a.name.localeCompare(b.name));
  const launches: LaunchJournalRow[] = [];
  for (const entry of selected) {
    const raw = await readFile(path.join(folder, entry.name), "utf8").catch(() => null);
    if (!raw) continue;
    let parsed: unknown;
    try { parsed = JSON.parse(raw); } catch { continue; }
    const row = launchRowSchema.safeParse(parsed);
    if (!row.success) continue;
    const launchId = row.data.launchId ?? entry.name.replace(/\.json$/, "");
    launches.push({
      launchId,
      ...(row.data.projectId ? { projectId: row.data.projectId } : {}),
      ...(row.data.itemId ? { itemId: row.data.itemId } : {}),
      ...(row.data.workspaceId ? { workspaceId: row.data.workspaceId } : {}),
      ...(row.data.spaceId ? { spaceId: row.data.spaceId } : {}),
      ...(row.data.agentId ? { agentId: row.data.agentId } : {}),
      ...(row.data.pageId ? { pageId: row.data.pageId } : {}),
      ...(row.data.defId ? { defId: row.data.defId } : {}),
      ...(row.data.workflowStage ? { workflowStage: row.data.workflowStage } : {}),
      ...(row.data.stage ? { stage: row.data.stage } : {}),
      ...(row.data.status ? { status: row.data.status } : {}),
      ...(row.data.archivedAt ? { archivedAt: row.data.archivedAt } : {}),
      ...(row.data.title ? { title: row.data.title } : {}),
      ...(row.data.createdAt ?? row.data.at ? { createdAt: row.data.createdAt ?? row.data.at } : {}),
    });
  }
  return launches;
}

async function defaultLoadSpacePages(root: string, knownItemTitles?: ReadonlyMap<string, string>): Promise<ReportSpacePage[]> {
  const raw = await readFile(path.join(root, "spaces" + ".json"), "utf8").catch(() => null);
  if (!raw) return [];
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return []; }
  const known = spacesFileSchema.safeParse(parsed);
  if (!known.success) return [];
  const [launches, board] = await Promise.all([
    readLaunchJournals(root),
    knownItemTitles ? Promise.resolve(null) : defaultLoadBoard(root).catch(() => ({ boards: [] })),
  ]);
  const itemTitles = new Map<string, string>(knownItemTitles);
  if (board) {
    for (const snapshot of board.boards) {
      for (const item of snapshot.items) {
        if (!itemTitles.has(item.id)) itemTitles.set(item.id, item.title);
      }
    }
  }
  const pages: ReportSpacePage[] = [];
  const spaces = Object.values(known.data.entries).sort((a, b) => (a.updatedAt ?? "").localeCompare(b.updatedAt ?? "") || (a.key ?? "").localeCompare(b.key ?? ""));
  for (const space of spaces) {
    const spaceId = space.workspaceId ?? space.key;
    if (!spaceId) continue;
    const spacePages = launches
      .filter(launch => launch.workspaceId === spaceId || launch.spaceId === spaceId)
      .sort((a, b) => (a.createdAt ?? "").localeCompare(b.createdAt ?? "") || a.launchId.localeCompare(b.launchId));
    const linkedTaskTitles = spacePages
      .map(launch => (launch.itemId ? itemTitles.get(launch.itemId) : undefined))
      .filter((value): value is string => Boolean(value));
    const spaceTitle = resolveSpaceDisplayTitle({
      wsTitle: space.title,
      storedTitle: space.key,
      taskTitles: linkedTaskTitles,
      archived: space.state === "archived" || space.state === "closed",
      formatMultiTask: (firstTitle, count) => t("boot.spaceMultiTaskTitle", { title: firstTitle, count }),
      untitledFallback: t("boot.spaceUntitled"),
      archivedFallback: t("boot.spaceArchivedUntitled"),
    });
    for (const launch of spacePages) {
      const pageId = launch.pageId ?? launch.agentId ?? launch.launchId;
      const title =
        sanitizeDisplayTitle(launch.itemId ? itemTitles.get(launch.itemId) : undefined, { allowPlaceholder: true })
        ?? sanitizeDisplayTitle(launch.title, { allowPlaceholder: true })
        ?? sanitizeDisplayTitle(launch.workflowStage, { allowPlaceholder: true })
        ?? sanitizeDisplayTitle(launch.defId, { allowPlaceholder: true })
        ?? (isRawInternalId(launch.launchId)
          ? `${t("launchStatus.sessionFallback")} ${shortEntityTag(launch.launchId)}`
          : sanitizeDisplayTitle(launch.launchId, { allowPlaceholder: true }) ?? t("launchStatus.sessionFallback"));
      const stage = launch.workflowStage ?? launch.stage;
      const status = launch.archivedAt ? "archived" : launch.stage;
      pages.push({
        spaceId,
        spaceTitle,
        pageId,
        title,
        ...(stage ? { stage } : {}),
        ...(status ? { status } : {}),
      });
    }
  }
  return pages;
}

async function defaultLoadLaunches(root: string, knownItemTitles?: ReadonlyMap<string, string>): Promise<ReportLaunch[]> {
  const [journals, board] = await Promise.all([
    readLaunchJournals(root),
    knownItemTitles ? Promise.resolve(null) : defaultLoadBoard(root).catch(() => ({ boards: [] })),
  ]);
  const itemTitles = new Map<string, string>(knownItemTitles);
  if (board) {
    for (const snapshot of board.boards) {
      for (const item of snapshot.items) {
        if (!itemTitles.has(item.id)) itemTitles.set(item.id, item.title);
      }
    }
  }
  return journals.map(journal => {
    const status = journal.archivedAt ? "archived" : (journal.status ?? journal.stage);
    const linkedTitle = journal.itemId ? sanitizeDisplayTitle(itemTitles.get(journal.itemId), { allowPlaceholder: true, maxLength: 120 }) : null;
    const journalTitle = sanitizeDisplayTitle(journal.title, { allowPlaceholder: true, maxLength: 120 });
    const workflowStage = sanitizeDisplayTitle(journal.workflowStage, { allowPlaceholder: true, maxLength: 120 })
      ?? sanitizeDisplayTitle(journal.defId, { allowPlaceholder: true, maxLength: 120 });
    const stage = linkedTitle ?? journalTitle ?? workflowStage ?? (journal.stage && journal.stage !== status ? sanitizeDisplayTitle(journal.stage, { allowPlaceholder: true, maxLength: 120 }) : null);
    return {
      launchId: journal.launchId,
      ...(journal.projectId ? { projectId: journal.projectId } : {}),
      ...(journal.itemId ? { itemId: journal.itemId } : {}),
      ...(stage ? { stage } : {}),
      ...(status ? { status } : {}),
      ...(journal.createdAt ? { createdAt: journal.createdAt } : {}),
    };
  });
}

const artboardManifestSchema = z.looseObject({
  id: z.string().min(1),
  title: z.string().optional(),
  file: z.string().min(1),
  kind: z.string().optional(),
  width: z.number().optional(),
  height: z.number().optional(),
  group: z.string().optional(),
  stageId: z.string().optional(),
  note: z.string().optional(),
  x: z.number().optional(),
  y: z.number().optional(),
});

const stageManifestSchema = z.looseObject({
  id: z.string().optional(),
  title: z.string().optional(),
  kind: z.string().optional(),
  summary: z.string().optional(),
  order: z.number().optional(),
});

const overviewManifestSchema = z.looseObject({
  goal: z.string().optional(),
  summary: z.string().optional(),
  audience: z.string().optional(),
  inScope: z.array(z.string()).optional(),
  outOfScope: z.array(z.string()).optional(),
  goals: z.array(z.string()).optional(),
  nonGoals: z.array(z.string()).optional(),
});

const manifestSchema = z.looseObject({
  version: z.number().optional(),
  title: z.string().min(1),
  kind: z.string().optional(),
  archetype: z.enum(["diagram", "spec", "ui"]).optional(),
  description: z.string().optional(),
  overview: overviewManifestSchema.optional(),
  stages: z.array(stageManifestSchema).optional(),
  artboards: z.array(artboardManifestSchema).default([]),
  connections: z.array(artboardConnectionSchema).optional(),
  storyOrder: z.array(z.string().min(1)).optional(),
});

const SUMMARY_MAX_CHARS = 240;

/** The first readable one-line summary of a design: goal, overview summary, description, then its first stage. */
function manifestSummary(manifest: z.infer<typeof manifestSchema>): string | undefined {
  const raw = manifest.overview?.goal || manifest.overview?.summary || manifest.description || manifest.stages?.[0]?.summary || "";
  const text = raw.replace(/\s+/g, " ").trim();
  if (!text) return undefined;
  return text.length > SUMMARY_MAX_CHARS ? `${text.slice(0, SUMMARY_MAX_CHARS).trimEnd()}…` : text;
}

export interface DesignManifestData {
  title: string;
  kind?: string;
  archetype?: "diagram" | "spec" | "ui";
  description?: string;
  summary?: string;
  overview?: ReportOverview;
  stages?: ReportStage[];
  stageTitles?: string[];
  artboards: ReportArtboard[];
  connections?: ArtboardConnection[];
  storyOrder?: string[];
}

/** Reads design.json; artboards with a path that could climb out of the design folder are dropped. */
export async function readDesignManifest(designDir: string): Promise<DesignManifestData> {
  let raw: string;
  try { raw = await readFile(path.join(designDir, "design.json"), "utf8"); }
  catch { throw new Error(t("serverReport.missingManifest", { dir: designDir })); }
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { throw new Error(t("serverReport.invalidManifestJson", { dir: designDir })); }
  const result = manifestSchema.safeParse(parsed);
  if (!result.success) throw new Error(t("serverReport.invalidManifestFormat", { message: result.error.issues[0]?.message ?? "unknown" }));
  const artboards: ReportArtboard[] = result.data.artboards
    .filter(artboard => isSafeRelativeFile(artboard.file))
    .map(artboard => ({
      id: artboard.id,
      title: artboard.title?.trim() || artboard.id,
      file: artboard.file,
      ...(artboard.kind ? { kind: artboard.kind } : {}),
      ...(typeof artboard.width === "number" ? { width: Math.trunc(artboard.width) } : {}),
      ...(typeof artboard.height === "number" ? { height: Math.trunc(artboard.height) } : {}),
      ...(artboard.group ? { group: artboard.group } : {}),
      ...(artboard.stageId ? { stageId: artboard.stageId } : {}),
      ...(artboard.note ? { note: artboard.note } : {}),
      ...(typeof artboard.x === "number" ? { x: Math.trunc(artboard.x) } : {}),
      ...(typeof artboard.y === "number" ? { y: Math.trunc(artboard.y) } : {}),
    }));
  const rawOverview = result.data.overview;
  const overview: ReportOverview | undefined = rawOverview ? {
    ...(rawOverview.goal ? { goal: rawOverview.goal } : {}),
    ...(rawOverview.summary ? { summary: rawOverview.summary } : {}),
    ...(rawOverview.audience ? { audience: rawOverview.audience } : {}),
    ...(rawOverview.inScope?.length ? { inScope: rawOverview.inScope } : {}),
    ...(rawOverview.outOfScope?.length ? { outOfScope: rawOverview.outOfScope } : {}),
    ...(rawOverview.goals?.length ? { goals: rawOverview.goals } : {}),
    ...(rawOverview.nonGoals?.length ? { nonGoals: rawOverview.nonGoals } : {}),
  } : undefined;
  let stages: ReportStage[] = (result.data.stages ?? [])
    .filter((stage, index) => Boolean(stage.id || stage.title?.trim()))
    .map((stage, index) => ({
      id: stage.id ?? `stage-${index + 1}`,
      title: stage.title?.trim() || t("serverReport.defaultStageTitle", { index: index + 1 }),
      ...(stage.kind ? { kind: stage.kind } : {}),
      ...(stage.summary?.trim() ? { summary: stage.summary.trim() } : {}),
      order: typeof stage.order === "number" ? stage.order : index,
    }))
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  if (!stages.length && artboards.length) {
    const titles: string[] = [];
    for (const artboard of artboards) {
      const title = artboard.group?.trim() || t("serverReport.defaultArtboardGroup");
      if (!titles.includes(title)) titles.push(title);
    }
    stages = titles.map((title, index) => ({ id: `stage-${index + 1}`, title, order: index }));
  }
  const stageTitles = stages.map(stage => stage.title);
  const summary = manifestSummary(result.data);
  return {
    title: result.data.title,
    ...(result.data.kind ? { kind: result.data.kind } : {}),
    ...(result.data.archetype ? { archetype: result.data.archetype } : {}),
    ...(result.data.description ? { description: result.data.description } : {}),
    ...(summary ? { summary } : {}),
    ...(overview && Object.keys(overview).length ? { overview } : {}),
    ...(stages.length ? { stages } : {}),
    ...(stageTitles.length ? { stageTitles } : {}),
    artboards,
    ...(result.data.connections?.length ? { connections: result.data.connections } : {}),
    ...(result.data.storyOrder?.length ? { storyOrder: result.data.storyOrder } : {}),
  };
}

/** Reads a design's workflow decisions, delivery proof and attached report bodies for the single-design share workbench. */
async function readDesignShareExtras(designDir: string): Promise<{ workflow: ReportWorkflow; reports: ReportAttachedReport[] }> {
  const state = await readDesignState(designDir);
  const rawDelivery = state.workflow.delivery;
  const delivery = rawDelivery
    ? sanitizeLocalPaths({
        deliveredAt: rawDelivery.deliveredAt,
        ...(rawDelivery.commit ? { commit: rawDelivery.commit } : {}),
        ...(rawDelivery.branch ? { branch: rawDelivery.branch } : {}),
        ...(rawDelivery.taskId ? { taskId: rawDelivery.taskId } : {}),
        ...(rawDelivery.summary ? { summary: rawDelivery.summary } : {}),
        actor: rawDelivery.actor ?? "reconciler",
      })
    : rawDelivery === null
      ? null
      : undefined;
  const workflow: ReportWorkflow = {
    state: state.workflow.state,
    ...(state.workflow.activeBaseline !== undefined ? { activeBaseline: state.workflow.activeBaseline } : {}),
    ...(state.workflow.workingVersion ? { workingVersion: state.workflow.workingVersion } : {}),
    ...(state.workflow.lastActor ? { lastActor: state.workflow.lastActor } : {}),
    ...(delivery !== undefined ? { delivery } : {}),
    decisions: state.workflow.decisions.map(decision => {
      const rawEv = decision.evidence;
      const safeEvidence = rawEv
        ? sanitizeLocalPaths({
            ...(rawEv.turnId ? { turnId: rawEv.turnId } : {}),
            ...(rawEv.quote ? { quote: rawEv.quote } : {}),
            ...(rawEv.commit ? { commit: rawEv.commit } : {}),
            ...(rawEv.taskId ? { taskId: rawEv.taskId } : {}),
            ...(typeof rawEv.filesChanged === "number" ? { filesChanged: rawEv.filesChanged } : {}),
            ...(rawEv.note ? { note: rawEv.note } : {}),
          })
        : undefined;
      return {
        id: decision.id,
        title: decision.title,
        ...(decision.context ? { context: decision.context } : {}),
        ...(decision.stageId ? { stageId: decision.stageId } : {}),
        ...(decision.artboardId ? { artboardId: decision.artboardId } : {}),
        blocking: decision.blocking,
        options: decision.options.map(option => ({
          id: option.id,
          label: option.label,
          ...(option.description ? { description: option.description } : {}),
          ...(option.recommended !== undefined ? { recommended: option.recommended } : {}),
        })),
        status: decision.status,
        ...(decision.chosenOptionId !== undefined ? { chosenOptionId: decision.chosenOptionId } : {}),
        ...(decision.resolutionNote ? { resolutionNote: decision.resolutionNote } : {}),
        ...(decision.actor ? { actor: decision.actor } : {}),
        ...(safeEvidence && Object.keys(safeEvidence).length ? { evidence: safeEvidence } : {}),
      };
    }),
  };
  const reports: ReportAttachedReport[] = [];
  for (const report of state.reports) {
    if (!isSafeRelativeFile(report.file) || !report.file.startsWith("reports/")) continue;
    const content = await readFile(path.join(designDir, ...report.file.split("/")), "utf8").catch(() => null);
    if (content === null) continue;
    reports.push({
      id: report.id,
      title: report.title,
      kind: report.kind,
      format: report.format,
      file: report.file,
      ...(report.summary ? { summary: report.summary } : {}),
      content,
    });
  }
  return { workflow, reports };
}

const designCommentSchema = z.looseObject({
  id: z.string().optional(),
  number: z.number().optional(),
  body: z.string().optional(),
  status: z.string().optional(),
  createdAt: z.union([z.string(), z.number()]).optional(),
  resolvedAt: z.union([z.string(), z.number()]).optional(),
  resolution: z.string().optional(),
  anchor: z.looseObject({ artboardId: z.string().optional() }).optional(),
});

const commentsFileSchema = z.looseObject({ comments: z.array(designCommentSchema).default([]) });

function timestampText(value: string | number | undefined): string | undefined {
  if (typeof value === "string") return value;
  if (typeof value === "number" && Number.isFinite(value)) return new Date(value).toISOString();
  return undefined;
}

export async function readDesignComments(designDir: string): Promise<ReportComment[]> {
  const raw = await readFile(path.join(designDir, "comments.json"), "utf8").catch(() => null);
  if (!raw) return [];
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return []; }
  const file = commentsFileSchema.safeParse(parsed);
  if (!file.success) return [];
  const comments: ReportComment[] = [];
  file.data.comments.forEach((comment, index) => {
    if (!comment.body) return;
    const createdAt = timestampText(comment.createdAt);
    const resolvedAt = timestampText(comment.resolvedAt);
    comments.push({
      id: comment.id ?? `comment-${index + 1}`,
      ...(typeof comment.number === "number" ? { number: comment.number } : {}),
      body: comment.body,
      ...(comment.status ? { status: comment.status } : {}),
      ...(createdAt ? { createdAt } : {}),
      ...(resolvedAt ? { resolvedAt } : {}),
      ...(comment.resolution ? { resolution: comment.resolution } : {}),
      ...(comment.anchor?.artboardId ? { artboardId: comment.anchor.artboardId } : {}),
    });
  });
  return comments;
}

function trimComments(comments: ReportComment[] | undefined): ReportComment[] | undefined {
  if (!comments?.length) return undefined;
  const parsed = z.array(z.looseObject({
    id: z.union([z.string(), z.number()]).optional(),
    number: z.number().optional(),
    body: z.string(),
    author: z.string().optional(),
    status: z.string().optional(),
    createdAt: z.string().optional(),
    resolvedAt: z.string().nullable().optional(),
    resolution: z.string().optional(),
    artboardId: z.string().optional(),
  })).safeParse(comments.map(comment => ({
    id: comment.id,
    number: comment.number,
    body: comment.body,
    author: comment.author,
    status: comment.status,
    createdAt: comment.createdAt,
    resolvedAt: comment.resolvedAt,
    resolution: comment.resolution,
    artboardId: comment.artboardId,
  })));
  if (!parsed.success) return undefined;
  return parsed.data.flatMap((comment, index) => comment.body ? [{
    id: String(comment.id ?? `comment-${index + 1}`),
    ...(typeof comment.number === "number" ? { number: comment.number } : {}),
    body: comment.body,
    ...(comment.author ? { author: comment.author } : {}),
    ...(comment.status ? { status: comment.status } : {}),
    ...(comment.createdAt ? { createdAt: comment.createdAt } : {}),
    ...(comment.resolvedAt !== undefined ? { resolvedAt: comment.resolvedAt } : {}),
    ...(comment.resolution ? { resolution: comment.resolution } : {}),
    ...(comment.artboardId ? { artboardId: comment.artboardId } : {}),
  }] : []);
}

function trimNote(
  item: BoardItem,
  projectName: string | null,
  poolName: string | null,
  comments: ReportComment[] | undefined,
): ReportNote {
  return reportNoteSchema.parse({
    id: item.id,
    projectId: item.projectId,
    ...(projectName ? { projectName } : {}),
    kind: item.kind,
    title: item.title,
    body: item.body,
    status: item.status,
    priority: item.priority,
    pinned: item.pinned,
    due: item.due ?? null,
    tags: item.tags ?? [],
    parentId: item.parentId ?? null,
    poolId: item.poolId ?? null,
    ...(poolName ? { poolName } : {}),
    ...(item.repoId ? { repoId: item.repoId } : {}),
    ...(item.workType ? { workType: item.workType } : {}),
    completedAt: item.completedAt ?? null,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
    deletedAt: item.deletedAt,
    revision: item.revision,
    ...(comments?.length ? { comments } : {}),
  });
}

async function writeJsonAtomic(file: string, value: unknown): Promise<void> {
  await atomicWriteJson(file, value);
}

const recordQueues = new Map<string, Promise<unknown>>();

function withRecordsLock<T>(root: string, work: () => Promise<T>): Promise<T> {
  const key = path.resolve(root);
  const previous = recordQueues.get(key) ?? Promise.resolve();
  const run = previous.catch(() => undefined).then(() =>
    withFileLock(`${exportRecordsFile(key)}.lock`, () => work()),
  );
  const tail = run.then(() => undefined, () => undefined);
  recordQueues.set(key, tail);
  tail.then(() => { if (recordQueues.get(key) === tail) recordQueues.delete(key); });
  return run;
}

export interface ExportRecordOptions {
  root?: string;
  env?: Record<string, string | undefined>;
}

function recordRoot(options: ExportRecordOptions = {}): string {
  return path.resolve(options.root ?? reportRoot(options.env));
}

async function readRecords(root: string): Promise<ExportRecord[]> {
  const raw = await readFile(exportRecordsFile(root), "utf8").catch(error => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  });
  if (raw === null) return [];
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { throw new Error(t("serverReport.recordsCorrupted")); }
  let rows: unknown[] | null = null;
  if (Array.isArray(parsed)) rows = parsed;
  else if (parsed && typeof parsed === "object" && "exports" in parsed && Array.isArray(parsed.exports)) rows = parsed.exports;
  if (!rows) throw new Error(t("serverReport.recordsInvalidFormat"));
  return rows.flatMap(row => {
    const checked = exportRecordSchema.safeParse(row);
    return checked.success ? [checked.data] : [];
  });
}

export async function listExportRecords(options: ExportRecordOptions = {}): Promise<ExportRecord[]> {
  return readRecords(recordRoot(options));
}

export async function getExportRecord(id: string, options: ExportRecordOptions = {}): Promise<ExportRecord | null> {
  if (!/^[A-Za-z0-9._-]{1,128}$/.test(id)) return null;
  const records = await listExportRecords(options);
  return records.find(record => record.id === id) ?? null;
}

export async function upsertExportRecord(record: ExportRecord, options: ExportRecordOptions = {}): Promise<ExportRecord> {
  const root = recordRoot(options);
  const checked = exportRecordSchema.parse(record);
  return withRecordsLock(root, async () => {
    const records = await readRecords(root);
    const index = records.findIndex(item => item.id === checked.id);
    if (index >= 0) records[index] = checked;
    else records.push(checked);
    await writeJsonAtomic(exportRecordsFile(root), { version: 1, exports: records });
    return checked;
  });
}

export async function updateExportRecord(id: string, patch: Partial<Omit<ExportRecord, "id">>, options: ExportRecordOptions = {}): Promise<ExportRecord | null> {
  const root = recordRoot(options);
  return withRecordsLock(root, async () => {
    const records = await readRecords(root);
    const index = records.findIndex(item => item.id === id);
    if (index < 0) return null;
    const updated = exportRecordSchema.parse({ ...records[index], ...patch, id });
    records[index] = updated;
    await writeJsonAtomic(exportRecordsFile(root), { version: 1, exports: records });
    return updated;
  });
}

const SHARE_ID_RE = /^[a-f0-9]{32}$/;

/**
 * Whether an existing export record represents the same design as `(designKey, designSlug)`.
 * Exact keys always match; when either side lacks an explicit library key (legacy records or
 * slug-fallback keys), same slug matches so duplicates consolidate cleanly without colliding
 * two distinct explicit `note-*` / `ws-*` libraries that share a slug.
 */
export function isSameDesignShare(record: ExportRecord, designKey: string, designSlug: string): boolean {
  if (record.scope !== "design") return false;
  if (record.designSlug !== designSlug) return false;
  const recKey = record.designKey?.trim();
  if (!recKey || recKey === designSlug || designKey === designSlug) return true;
  return recKey === designKey;
}

function isInsideExportsDir(root: string, targetDir: string): boolean {
  const base = path.resolve(exportsDirectory(root));
  const resolved = path.resolve(targetDir);
  const rel = path.relative(base, resolved);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

async function removeObsoleteExportDirs(root: string, dirs: readonly string[], keepDir?: string): Promise<void> {
  const keep = keepDir ? path.resolve(keepDir) : null;
  for (const dir of new Set(dirs.map(item => path.resolve(item)))) {
    if (keep && dir === keep) continue;
    if (!isInsideExportsDir(root, dir)) continue;
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function activateExportRecord(
  root: string,
  id: string,
  patch: Partial<Omit<ExportRecord, "id">>,
  supersede?: { designKey: string; designSlug: string },
): Promise<{ record: ExportRecord | null; replacedDirs: string[] }> {
  return withRecordsLock(root, async () => {
    const records = await readRecords(root);
    const index = records.findIndex(item => item.id === id);
    if (index < 0) return { record: null, replacedDirs: [] };
    const updated = exportRecordSchema.parse({ ...records[index], ...patch, id });
    records[index] = updated;
    const replacedDirs: string[] = [];
    const next = supersede
      ? records.filter(item => {
        if (item.id === id) return true;
        if (item.status === "serving" && isSameDesignShare(item, supersede.designKey, supersede.designSlug)) {
          replacedDirs.push(item.dir);
          return false;
        }
        return true;
      })
      : records;
    await writeJsonAtomic(exportRecordsFile(root), { version: 1, exports: next });
    return { record: updated, replacedDirs };
  });
}

/** Builds one self-contained export folder (snapshot.json + index.html + player.html + copied design files) and records it. */
export async function buildExport(input: ReportExportRequestInput, deps: BuildExportDeps = {}): Promise<BuildExportResult> {
  const request = reportExportRequestSchema.parse(input);
  const env = deps.env ?? process.env;
  const root = path.resolve(deps.root ?? reportRoot(env));
  const now = deps.now ?? (() => new Date());
  const createdAt = now().toISOString();
  const id = `exp-${createdAt.replace(/[-:.TZ]/g, "").slice(0, 14)}-${randomBytes(4).toString("hex")}`;
  const shareId = deps.shareId && SHARE_ID_RE.test(deps.shareId) ? deps.shareId : randomBytes(16).toString("hex");
  const library = deps.library ?? new DesignLibrary(path.join(root, "designs"), { now });
  const exportDir = path.join(exportsDirectory(root), id);

  let notes: ReportNote[] = [];
  let designs: ReportDesign[] = [];
  let designSnapshot: BuildExportResult["designSnapshot"];
  let resolvedDesignKey: string | undefined;
  let resolvedDesignSlug: string | undefined;
  let resolvedPoolName: string | undefined;
  const designsToCopy: Array<{ sourceDir: string; target: string }> = [];
  const designArchetypes = new Map<string, string>();
  let title = request.title?.trim() || t("serverReport.defaultExportTitle");
  let spacePages: ReportSpacePage[] | undefined;
  let launches: ReportLaunch[] | undefined;
  let designTaskTitles = new Map<string, string>();

  if (request.scope === "design") {
    if (!request.designDir) throw new Error(t("serverReport.designDirRequired"));
    const sourceDir = path.resolve(request.designDir);
    const info = await stat(sourceDir).catch(() => null);
    if (!info?.isDirectory()) throw new Error(t("serverReport.designDirMissing", { dir: request.designDir }));
    const manifest = await readDesignManifest(sourceDir);
    const slug = assertSafeSegment(request.slug ?? path.basename(sourceDir), t("serverDesign.segmentDesignSlug"));
    const key = assertSafeSegment(request.key ?? slug, t("serverDesign.segmentLibraryKey"));
    resolvedDesignKey = key;
    resolvedDesignSlug = slug;
    title = request.title?.trim() || manifest.title || slug;
    const result = await library.snapshotDesign({ key, slug, sourceDir, title });
    designSnapshot = { key, slug, commit: result.commit, previous: result.previous, snapshotCreated: true };
    const comments = request.include.comments ? await readDesignComments(sourceDir) : undefined;
    const extras = await readDesignShareExtras(sourceDir);
    const referencedTaskIds = new Set<string>();
    if (extras.workflow.delivery?.taskId) referencedTaskIds.add(extras.workflow.delivery.taskId);
    for (const decision of extras.workflow.decisions) {
      if (decision.evidence?.taskId) referencedTaskIds.add(decision.evidence.taskId);
    }
    if (referencedTaskIds.size > 0) {
      designTaskTitles = await loadTaskTitlesByIds(root, referencedTaskIds, deps, request);
    }
    const exportPath = `designs/${slug}`;
    if (manifest.archetype) designArchetypes.set(exportPath, manifest.archetype);
    designs = [{
      key,
      slug,
      title: manifest.title || title,
      ...(manifest.description ? { description: manifest.description } : {}),
      ...(manifest.kind ? { kind: manifest.kind } : {}),
      ...(manifest.overview ? { overview: manifest.overview } : {}),
      ...(manifest.stages?.length ? { stages: manifest.stages } : {}),
      workflow: extras.workflow,
      ...(extras.reports.length ? { reports: extras.reports } : {}),
      artboards: manifest.artboards.map(artboard => ({ ...artboard, relPath: `${exportPath}/${artboard.file}` })),
      ...(manifest.connections?.length ? { connections: manifest.connections } : {}),
      ...(manifest.storyOrder?.length ? { storyOrder: manifest.storyOrder } : {}),
      snapshotPath: `designs/${result.dir}`,
      exportPath,
      lastCommit: result.commit,
      ...(comments?.length ? { comments } : {}),
    }];
    designsToCopy.push({ sourceDir, target: slug });
  } else {
    const poolId = request.poolId?.trim();
    const wanted = request.boardPath?.trim();
    let scopedNoteIds: Set<string> | null = null;
    const poolNames = request.include.notes || (request.scope === "pool" && Boolean(poolId))
      ? await loadPoolNames(root)
      : new Map<string, string>();
    const needBoard = request.include.notes || request.include.designs || request.include.spacePages || request.include.launches;
    const data = needBoard
      ? (deps.loadBoard ? await deps.loadBoard(request) : await defaultLoadBoard(root))
      : null;
    const names = new Map<string, string>([[INBOX_PROJECT_ID, t("board.inbox")]]);
    const itemTitles = new Map<string, string>();
    if (data) {
      for (const project of data.projects ?? []) {
        const clean = cleanEntityName(project.name);
        if (clean) names.set(project.id, clean);
      }
      for (const board of data.boards) {
        for (const item of board.items) {
          if (item.id && item.title) itemTitles.set(item.id, item.title);
        }
      }
      const rows = data.boards.flatMap(board => board.items.map(item => ({ item, boardProjectId: board.projectId })));
      const byBoard = wanted
        ? rows.filter(({ item, boardProjectId }) => {
          const projectId = item.projectId || boardProjectId;
          return projectId === wanted || names.get(projectId) === wanted;
        })
        : rows;
      const selectedIds = request.scope === "tasks" ? new Set(request.itemIds ?? []) : null;
      const byPool = poolId
        ? byBoard.filter(({ item, boardProjectId }) => (item.poolId ?? (item.projectId || boardProjectId)) === poolId)
        : byBoard;
      const scoped = request.scope === "board" ? byBoard.filter(({ item }) => !item.deletedAt)
        : request.scope === "tasks" ? (selectedIds ? byBoard.filter(({ item }) => selectedIds.has(item.id)) : [])
          : request.scope === "pool" ? byPool : byBoard;
      scopedNoteIds = new Set(scoped.map(({ item }) => item.id));
      if (request.include.notes) {
        if (data.title?.trim()) title = request.title?.trim() || data.title.trim();
        notes = scoped.map(({ item }) => {
          const projectName = item.projectId === INBOX_PROJECT_ID
            ? (names.get(INBOX_PROJECT_ID) ?? t("board.inbox"))
            : cleanEntityName(names.get(item.projectId));
          const poolName = resolveTaxonomyPoolName(item.poolId, poolNames);
          return trimNote(
            item,
            projectName,
            poolName,
            request.include.comments ? trimComments(data.comments?.[item.id]) : undefined,
          );
        });
      }
    }
    if (request.scope === "pool" && poolId) {
      resolvedPoolName = poolId === INBOX_PROJECT_ID
        ? (names.get(INBOX_PROJECT_ID) ?? t("board.inbox"))
        : (resolveTaxonomyPoolName(poolId, poolNames, names) ?? undefined);
      if (!request.title?.trim() && !data?.title?.trim() && resolvedPoolName) {
        title = resolvedPoolName;
      }
    }
    if (request.include.designs) {
      const snapshots = await library.listDesigns();
      const linkStore = deps.links ?? new LinkStore({ file: path.join(root, "links.json") });
      const linkIndex = await linkStore.snapshotIndex().catch(() => null);
      const candidates: Array<{
        key: string; slug: string; title: string; dir: string; lastCommit: string | null;
        noteIds: Set<string>;
        projectIds: Set<string>;
      }> = [];
      for (const entry of snapshots) {
        if (entry.key === REPORT_LIBRARY_KEY) continue;
        const ref = designRef(entry.key, entry.slug);
        const noteIds = new Set<string>();
        if (entry.key.startsWith("note-")) noteIds.add(entry.key.slice("note-".length));
        for (const linked of linkIndex?.tasksByDesign.get(ref) ?? []) {
          noteIds.add(linked.taskId);
        }
        const projectIds = new Set<string>();
        const directProject = linkIndex?.projectByDesign.get(ref);
        if (directProject) projectIds.add(directProject);
        for (const wsId of linkIndex?.spacesByDesign.get(ref) ?? []) {
          const spaceProject = linkIndex?.projectBySpace.get(wsId);
          if (spaceProject) projectIds.add(spaceProject);
        }
        candidates.push({
          key: entry.key,
          slug: entry.slug,
          title: entry.title,
          dir: path.join(library.root, entry.key, entry.slug),
          lastCommit: entry.lastCommit,
          noteIds,
          projectIds,
        });
      }
      const includeAllDesigns = request.scope === "pool" && !poolId;
      const wantedPoolIds = new Set<string>();
      if (request.scope === "board" && wanted) {
        wantedPoolIds.add(wanted);
        for (const [pid, pname] of poolNames) {
          if (pname === wanted) wantedPoolIds.add(pid);
        }
        if (data) {
          for (const board of data.boards) {
            for (const item of board.items) {
              const pid = item.projectId || board.projectId;
              if (!item.deletedAt && (pid === wanted || names.get(pid) === wanted) && item.poolId) {
                wantedPoolIds.add(item.poolId);
              }
            }
          }
        }
      }
      const deletedNoteIds = new Set<string>();
      if (data) {
        for (const board of data.boards) {
          for (const item of board.items) {
            if (item.deletedAt) deletedNoteIds.add(item.id);
          }
        }
      }
      const inScope = (candidate: { noteIds: Set<string>; projectIds: Set<string> }): boolean => {
        if (includeAllDesigns) return true;
        if (request.scope === "pool" && poolId && candidate.projectIds.has(poolId)) return true;
        if (request.scope === "board") {
          if (wanted) {
            for (const pid of candidate.projectIds) if (wantedPoolIds.has(pid)) return true;
          } else {
            // Whole-board export includes standalone/pool-bound designs unless exclusively linked to soft-deleted tasks.
            const liveLinked = [...candidate.noteIds].filter(id => !deletedNoteIds.has(id));
            if (candidate.projectIds.size > 0 || (candidate.noteIds.size === 0) || liveLinked.length > 0) return true;
          }
        }
        if (!scopedNoteIds) return true;
        for (const noteId of candidate.noteIds) if (scopedNoteIds.has(noteId)) return true;
        return false;
      };
      const selected = candidates.filter(inScope).sort((a, b) => `${a.key}/${a.slug}`.localeCompare(`${b.key}/${b.slug}`));
      for (const candidate of selected) {
        let key: string, slug: string;
        try {
          key = assertSafeSegment(candidate.key, t("serverDesign.segmentLibraryKey"));
          slug = assertSafeSegment(candidate.slug, t("serverDesign.segmentDesignSlug"));
        } catch { continue; }
        const info = await stat(candidate.dir).catch(() => null);
        if (!info?.isDirectory()) continue;
        let manifest: DesignManifestData;
        try { manifest = await readDesignManifest(candidate.dir); }
        catch { manifest = { title: candidate.title, artboards: [] }; }
        const comments = request.include.comments ? await readDesignComments(candidate.dir) : undefined;
        const exportPath = `designs/${key}/${slug}`;
        if (manifest.archetype) designArchetypes.set(exportPath, manifest.archetype);
        designs.push({
          key,
          slug,
          title: manifest.title || candidate.title,
          ...(manifest.description ? { description: manifest.description } : {}),
          ...(manifest.kind ? { kind: manifest.kind } : {}),
          ...(manifest.overview ? { overview: manifest.overview } : {}),
          ...(manifest.stages?.length ? { stages: manifest.stages } : {}),
          artboards: manifest.artboards.map(artboard => ({ ...artboard, relPath: `${exportPath}/${artboard.file}` })),
          ...(manifest.connections?.length ? { connections: manifest.connections } : {}),
          ...(manifest.storyOrder?.length ? { storyOrder: manifest.storyOrder } : {}),
          snapshotPath: `designs/${key}/${slug}`,
          exportPath,
          lastCommit: candidate.lastCommit,
          ...(comments?.length ? { comments } : {}),
        });
        designsToCopy.push({ sourceDir: candidate.dir, target: `${key}/${slug}` });
      }
    }
    if (request.include.spacePages) {
      const rawPages = deps.loadSpacePages
        ? await deps.loadSpacePages(root)
        : await defaultLoadSpacePages(root, itemTitles);
      spacePages = rawPages.map(page => ({
        ...page,
        spaceTitle: resolveSpaceDisplayTitle({
          wsTitle: page.spaceTitle,
          wsName: page.spaceId,
          archived: page.status === "archived",
          untitledFallback: t("boot.spaceUntitled"),
          archivedFallback: t("boot.spaceArchivedUntitled"),
        }),
      }));
    }
    if (request.include.launches) {
      launches = deps.loadLaunches
        ? await deps.loadLaunches(root)
        : await defaultLoadLaunches(root, itemTitles);
    }
  }

  const EXPORT_DESIGN_EXCLUDES = ["comments.json", "workflow.json", "reports.json", "reports", "tweaks.json", "design.json"] as const;
  await mkdir(exportDir, { recursive: true });
  for (const design of designsToCopy) {
    await copyDesignTree(design.sourceDir, path.join(exportDir, "designs", design.target), {
      maxFileBytes: EXPORT_DESIGN_MAX_FILE_BYTES,
      maxTotalBytes: EXPORT_DESIGN_MAX_TOTAL_BYTES,
      exclude: EXPORT_DESIGN_EXCLUDES,
    });
  }
  // Instrument only the exported HTML copies (never source designs or library snapshots) so the sandboxed
  // share viewer can resize each iframe to its full rendered height instead of clipping at a fixed height.
  for (const design of designs) {
    const archetype = design.exportPath ? designArchetypes.get(design.exportPath) : undefined;
    for (const artboard of design.artboards) {
      if (artboard.kind === "image" || !/\.html?$/i.test(artboard.file) || !isSafeRelativeFile(artboard.file)) continue;
      const rel = artboard.relPath ?? (design.exportPath ? `${design.exportPath}/${artboard.file}` : "");
      if (!rel || rel.startsWith("/") || rel.includes("..")) continue;
      const target = path.join(exportDir, rel);
      const html = await readFile(target, "utf8").catch(() => null);
      if (html === null) continue;
      const next = injectDesignShareFrameScript(html, archetype ? { archetype } : undefined);
      if (next !== html) await writeFile(target, next, "utf8");
    }
  }
  const sanitizeRoots = [homedir(), paseoHome(env), root];
  const snapshot = exportSnapshotSchema.parse(sanitizeLocalPaths({
    version: 1,
    id,
    title,
    scope: request.scope,
    generatedAt: createdAt,
    snapshotAt: createdAt,
    include: request.include,
    notes,
    designs,
    ...(spacePages ? { spacePages } : {}),
    ...(launches ? { launches } : {}),
  }, sanitizeRoots));
  if (designTaskTitles.size > 0 && snapshot.designs[0]?.workflow) {
    const sanitizedTaskTitles = new Map<string, string>();
    for (const [taskId, taskTitle] of designTaskTitles) {
      sanitizedTaskTitles.set(taskId, sanitizeLocalPaths(taskTitle, sanitizeRoots));
    }
    designTaskTitles = sanitizedTaskTitles;
    const workflow = snapshot.designs[0].workflow;
    if (workflow.delivery?.taskId) {
      const resolvedTitle = sanitizedTaskTitles.get(workflow.delivery.taskId);
      if (resolvedTitle) {
        (workflow.delivery as typeof workflow.delivery & { taskTitle?: string }).taskTitle = resolvedTitle;
      }
    }
    for (const decision of workflow.decisions) {
      if (decision.evidence?.taskId) {
        const resolvedTitle = sanitizedTaskTitles.get(decision.evidence.taskId);
        if (resolvedTitle) {
          (decision.evidence as typeof decision.evidence & { taskTitle?: string }).taskTitle = resolvedTitle;
        }
      }
    }
  }
  const shareLang: "en" | "zh-CN" = currentLanguage().toLowerCase().startsWith("en") ? "en" : "zh-CN";
  const indexHtml = snapshot.scope === "design" && snapshot.designs.length === 1 && snapshot.designs[0]!.exportPath && isSafeRelativeFile(snapshot.designs[0]!.exportPath)
    ? renderDesignShareHtml(snapshot, snapshot.designs[0]!, {
        lang: shareLang,
        ...(designTaskTitles.size > 0 ? { taskTitles: designTaskTitles } : {}),
      })
    : renderReportIndexHtml(snapshot);
  await writeFile(path.join(exportDir, "snapshot.json"), `${JSON.stringify(snapshot, null, 2)}\n`, "utf8");
  await writeFile(path.join(exportDir, "index.html"), indexHtml, "utf8");
  await writeFile(path.join(exportDir, "player.html"), renderDesignPlayerHtml(snapshot), "utf8");
  if (request.scope === "design") {
    await writeFile(path.join(exportDir, "demo.html"), renderDemoRedirectHtml(title, { lang: shareLang }), "utf8");
  }
  const record = exportRecordSchema.parse({
    id,
    dir: exportDir,
    title: snapshot.title,
    scope: request.scope,
    createdAt,
    snapshotAt: createdAt,
    shareId,
    host: deps.host ?? "",
    port: deps.port ?? 0,
    status: "exported",
    ...(request.scope === "design" && resolvedDesignKey ? { designKey: resolvedDesignKey } : {}),
    ...(request.scope === "design" && resolvedDesignSlug ? { designSlug: resolvedDesignSlug } : {}),
    ...(request.scope === "pool" && request.poolId ? { poolId: request.poolId } : {}),
    ...(request.scope === "pool" && resolvedPoolName ? { poolName: resolvedPoolName } : {}),
    ...(request.scope === "tasks" && request.itemIds?.length ? { itemIds: request.itemIds } : {}),
    include: request.include,
  });
  await upsertExportRecord(record, { root });
  return { record, dir: exportDir, snapshot, ...(designSnapshot ? { designSnapshot } : {}) };
}

export interface PublishedDesignReport {
  id: string;
  url: string;
  demoUrl?: string;
  title: string;
  artboards: Array<{ id: string; title: string; file: string; png: string | null }>;
  snapshot?: string;
  snapshotCreated?: boolean;
  previous?: string | null;
}

export interface PublishReportOptions {
  root: string;
  request: ReportExportRequestInput;
  env?: Record<string, string | undefined>;
  now?: () => Date;
  library?: DesignLibrary;
  loadBoard?: BuildExportDeps["loadBoard"];
  loadSpacePages?: BuildExportDeps["loadSpacePages"];
  loadLaunches?: BuildExportDeps["loadLaunches"];
  host?: string;
  local?: boolean;
  port?: number;
  /** Path to the `notes` CLI entry; passed to the hub spawn (plugin host supplies it from Paseo config). */
  cliPath?: string;
  /** Opt-in to listen on 0.0.0.0; defaults to the saved share configuration. */
  allowAllInterfaces?: boolean;
  /** Test seam: start or reuse the LAN hub; defaults to spawning a detached `notes report serve` process. */
  ensureHub?: (options: { root: string; host: string; port?: number; allowAllInterfaces?: boolean; cliPath?: string }) => Promise<{ host: string; bindHost?: string; port: number; reused?: boolean }>;
}

/**
 * The shared canvas/board publish path: snapshots the design, builds the bundle and ensures the read-only LAN hub
 * serves it, then returns the shape shared/rpc.ts publishedReportSchema accepts.
 */
export async function publishReport(options: PublishReportOptions): Promise<PublishedDesignReport> {
  const env = options.env ?? process.env;
  const root = path.resolve(options.root);
  const savedConfig = await readShareConfig(root);
  const effectiveLocal = options.local ?? (options.host === undefined && savedConfig.mode === "local");
  const host = selectReportHost({ host: options.host, local: effectiveLocal });
  const port = options.port;
  if (port !== undefined && (!Number.isInteger(port) || port < 0 || port > 65535)) {
    throw new Error(t("serverReport.invalidPort", { port: String(options.port) }));
  }

  // Single-live policy for design shares: reuse the active shareId of the same design so previously
  // sent links seamlessly serve the updated export and /s/ never accumulates duplicate cards.
  let reuseShareId: string | undefined;
  let supersedeDesign: { designKey: string; designSlug: string } | undefined;
  if (options.request.scope === "design" && options.request.designDir) {
    const targetSlug = assertSafeSegment(options.request.slug ?? path.basename(path.resolve(options.request.designDir)), t("serverDesign.segmentDesignSlug"));
    const targetKey = assertSafeSegment(options.request.key ?? targetSlug, t("serverDesign.segmentLibraryKey"));
    supersedeDesign = { designKey: targetKey, designSlug: targetSlug };
    const existing = (await listExportRecords({ root }).catch(() => []))
      .filter(item => item.status === "serving" && isSameDesignShare(item, targetKey, targetSlug))
      .sort((a, b) => (Date.parse(b.snapshotAt || b.createdAt || "") || 0) - (Date.parse(a.snapshotAt || a.createdAt || "") || 0));
    if (existing[0]?.shareId && SHARE_ID_RE.test(existing[0].shareId)) {
      reuseShareId = existing[0].shareId;
    }
  }

  const result = await buildExport(options.request, {
    root,
    env,
    now: options.now,
    library: options.library,
    loadBoard: options.loadBoard,
    loadSpacePages: options.loadSpacePages,
    loadLaunches: options.loadLaunches,
    host,
    ...(port !== undefined ? { port } : {}),
    ...(reuseShareId ? { shareId: reuseShareId } : {}),
  });
  const allowAllInterfaces = options.allowAllInterfaces ?? (savedConfig.allowAllInterfaces === true || savedConfig.mode === "custom");
  const hub = await (options.ensureHub ?? ensureHubServer)({
    root, host,
    ...(port !== undefined ? { port } : {}),
    ...(allowAllInterfaces ? { allowAllInterfaces: true } : {}),
    ...(options.cliPath ? { cliPath: options.cliPath } : {}),
  });
  const rawUrl = `http://${hub.host}:${hub.port}/s/${result.record.shareId}/`;
  const { record: updated, replacedDirs } = await activateExportRecord(
    root,
    result.record.id,
    { host: hub.host, port: hub.port, url: rawUrl, status: "serving" },
    supersedeDesign,
  );
  if (!updated) throw new Error(t("serverReport.recordWriteFailed"));
  if (replacedDirs.length) await removeObsoleteExportDirs(root, replacedDirs, updated.dir);
  const url = options.host === undefined && options.local === undefined
    ? formatShareUrl(rawUrl, savedConfig, listShareHostCandidates())
    : rawUrl;
  const design = result.snapshot.designs[0];
  const demoUrl = options.request.scope === "design" ? `${url.replace(/\/?$/, "/")}demo.html` : undefined;
  const published: PublishedDesignReport = {
    id: result.record.id,
    url,
    ...(demoUrl ? { demoUrl } : {}),
    title: updated.title,
    artboards: (design?.artboards ?? []).map(artboard => ({ id: artboard.id, title: artboard.title, file: artboard.file, png: null })),
    ...(result.designSnapshot ? {
      snapshot: result.designSnapshot.commit,
      snapshotCreated: result.designSnapshot.snapshotCreated,
      previous: result.designSnapshot.previous,
    } : {}),
  };
  return published;
}

/** Ensures the detached share hub is alive whenever exports.json still has active `serving` records. */
export async function reviveServingHub(options: { root?: string; cliPath?: string; ensureHub?: PublishReportOptions["ensureHub"] } = {}): Promise<boolean> {
  if (!options.cliPath && !options.ensureHub) return false;
  const root = recordRoot(options);
  const serving = (await listExportRecords({ root })).filter(record => record.status === "serving");
  if (serving.length === 0) return false;
  const existing = await readReportServerState(root);
  const existingBind = existing ? existing.bindHost ?? (existing.host === "127.0.0.1" ? "127.0.0.1" : "0.0.0.0") : null;
  if (existing && existingBind && await verifyReportServer(existing.host, existing.port, 500, { bindHost: existingBind, expectedPid: existing.pid }).catch(() => false)) {
    return true;
  }
  const savedConfig = await readShareConfig(root);
  const local = savedConfig.mode === "local";
  let host: string;
  try {
    host = selectReportHost({ local });
  } catch {
    host = "127.0.0.1";
  }
  const preferredPort = serving.find(record => typeof record.port === "number" && record.port > 0)?.port;
  const allowAllInterfaces = savedConfig.allowAllInterfaces === true || savedConfig.mode === "custom";
  await (options.ensureHub ?? ensureHubServer)({
    root,
    host,
    ...(preferredPort ? { port: preferredPort } : {}),
    ...(allowAllInterfaces ? { allowAllInterfaces: true } : {}),
    ...(options.cliPath ? { cliPath: options.cliPath } : {}),
  });
  return true;
}

function formatMissingExportId(id: string): string {
  const trimmed = id.trim();
  if (!trimmed) return "";
  if (/^exp-/i.test(trimmed)) {
    const tail = trimmed.replace(/^exp-/i, "");
    return shortEntityTag(tail.length > 8 ? tail.slice(-8) : tail);
  }
  if (isRawInternalId(trimmed)) return shortEntityTag(trimmed);
  return trimmed;
}

/** Marks an export stopped; when it was the last serving export the hub process is stopped too. */
export async function stopExport(id: string, options: ExportRecordOptions & { stopHub?: (root: string) => Promise<void> } = {}): Promise<{ id: string; status: "stopped"; serverStopped: boolean }> {
  const root = recordRoot(options);
  const stopped = await updateExportRecord(id, { status: "stopped" }, { root });
  if (!stopped) throw new Error(t("serverReport.exportRecordNotFound", { id: formatMissingExportId(id) }));
  const serverStopped = await withHubLock(root, async () => {
    const remaining = (await listExportRecords({ root })).filter(record => record.status === "serving");
    if (remaining.length > 0) return false;
    try {
      await (options.stopHub ?? stopHubProcess)(root);
      return true;
    } catch {
      return false;
    }
  });
  return { id, status: "stopped", serverStopped };
}

export type { ExportSnapshot };
