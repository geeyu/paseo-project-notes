import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { manifestSchema, normalizeStages, type AttachedReportKind, type Manifest } from "../shared/canvas/design";
import { stageIdOf } from "../shared/canvas/view";
import type { DesignStatus } from "../shared/launch";
import { daemonHome } from "./steerable-providers";
import { isImplementationLaunch, listDesigns, needsDevSyncFor, readDesignState } from "./design-library";

const MAX_ITEMS = 100;
const MAX_STAGE_ARTBOARDS = 24;
const MAX_STAGE_REPORTS = 10;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}

export interface LaunchAgentRecordLite {
  itemId?: string | null;
  agentId?: string | null;
  workflowStage?: string | null;
  archivedAt?: string | null;
  stage?: string | null;
  bound?: boolean | null;
}

/** `$PASEO_HOME/plugin-data/project-notes/designs` — the single flat design library. */
export function designLibraryDir(home = daemonHome()): string {
  return join(home, "plugin-data", "project-notes", "designs");
}

async function defaultNoteLaunchRecords(): Promise<LaunchAgentRecordLite[]> {
  const dir = join(daemonHome(), "plugin-data", "project-notes", "launches");
  const files = await readdir(dir).catch(() => [] as string[]);
  const records: LaunchAgentRecordLite[] = [];
  await Promise.all(files.filter(file => file.endsWith(".json")).map(async (file) => {
    try {
      const record: unknown = JSON.parse(await readFile(join(dir, file), "utf8"));
      if (!isObject(record)) return;
      records.push({
        itemId: text(record.itemId),
        agentId: text(record.agentId),
        workflowStage: text(record.workflowStage),
        archivedAt: text(record.archivedAt),
        stage: text(record.stage),
        bound: record.bound === true,
      });
    } catch { /* one unreadable launch record must not hide the rest */ }
  }));
  return records;
}

export interface DesignStatusServiceOptions {
  /** Designs library root; defaults to `$PASEO_HOME/plugin-data/project-notes/designs`. */
  root?: () => string;
  noteLaunchRecords?: () => Promise<LaunchAgentRecordLite[]>;
}

/**
 * Design status per note, read straight from the flat library folder `designs/note-<itemId>/`.
 * Anything unavailable — no folder, no slug, unreadable manifest — is null, never an error.
 */
export class DesignStatusService {
  private readonly root: () => string;
  private readonly noteLaunchRecords: () => Promise<LaunchAgentRecordLite[]>;

  constructor(options: DesignStatusServiceOptions = {}) {
    this.root = options.root ?? (() => designLibraryDir());
    this.noteLaunchRecords = options.noteLaunchRecords ?? defaultNoteLaunchRecords;
  }

  async status(itemIds: readonly string[]): Promise<Record<string, DesignStatus | null>> {
    const ids = [...new Set(itemIds.filter(id => typeof id === "string" && id.length > 0))].slice(0, MAX_ITEMS);
    const result: Record<string, DesignStatus | null> = {};
    for (const id of ids) result[id] = null;
    if (!ids.length) return result;
    const root = this.root();
    const entries = await listDesigns({ root }).catch(() => []);
    let launchRecords: LaunchAgentRecordLite[] | null = null;
    for (const id of ids) {
      const key = `note-${id}`;
      const owned = entries.filter(candidate => candidate.key === key);
      if (!owned.length) continue;
      const records = async () => {
        launchRecords ??= await this.noteLaunchRecords().catch(() => []);
        return launchRecords;
      };
      const designs: NonNullable<DesignStatus["designs"]> = [];
      let activeImplementationAgentIds: string[] | null = null;
      for (const entry of owned) {
        const dir = join(root, entry.key, entry.slug);
        const state = await readDesignState(dir).catch(() => null);
        const detail: NonNullable<DesignStatus["designs"]>[number] = {
          slug: entry.slug,
          title: entry.title,
          ...(state ? {
            lifecycleState: state.workflow.state,
            activeBaseline: state.workflow.activeBaseline,
            workingVersion: state.workflow.workingVersion,
            openDecisions: state.workflow.decisions.filter(decision => decision.status === "open").length,
            openComments: state.openComments,
            reportCount: state.reports.length,
          } : {}),
        };
        if (state) {
          const manifest = await readManifestFile(dir);
          const stageArtboards = stageArtboardsOf(manifest, state.workflow.pendingChanges);
          if (stageArtboards.length) detail.stageArtboards = stageArtboards;
          const reports = state.reports.slice(0, MAX_STAGE_REPORTS).map(report => ({
            id: report.id,
            title: report.title,
            kind: report.kind as AttachedReportKind,
          }));
          if (reports.length) detail.reports = reports;
          activeImplementationAgentIds ??= [
            ...new Set(
              (await records())
                .filter(record => record.itemId === id && isImplementationLaunch(record))
                .map(record => record.agentId!),
            ),
          ];
          detail.needsDevSync = needsDevSyncFor(state.workflow, activeImplementationAgentIds);
        }
        designs.push(detail);
      }
      const newest = owned[0]!;
      const top = designs[0]!;
      result[id] = {
        branch: null,
        commit: newest.lastCommit,
        updatedAt: newest.updatedAt,
        key: newest.key,
        ...top,
        designs,
      };
    }
    return result;
  }
}

type PendingChange = { artboardId?: string; stageId?: string };

async function readManifestFile(dir: string): Promise<Manifest | null> {
  try {
    const parsed = manifestSchema.safeParse(JSON.parse(await readFile(join(dir, "design.json"), "utf8")));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function stageArtboardsOf(
  manifest: Manifest | null,
  pending: readonly PendingChange[],
): NonNullable<DesignStatus["stageArtboards"]> {
  if (!manifest || manifest.artboards.length === 0) return [];
  const stages = normalizeStages(manifest);
  const buckets = new Map<string, { stageId: string; stageTitle: string; artboards: Array<{ id: string; title: string; changed?: boolean }> }>();
  for (const stage of stages) buckets.set(stage.id, { stageId: stage.id, stageTitle: stage.title, artboards: [] });
  let count = 0;
  for (const artboard of manifest.artboards) {
    if (count >= MAX_STAGE_ARTBOARDS) break;
    const stageId = stageIdOf(artboard, stages);
    const bucket = stageId ? buckets.get(stageId) : undefined;
    const stage = stageId ? stages.find(candidate => candidate.id === stageId) : undefined;
    const target = bucket ?? (stage ? { stageId: stage.id, stageTitle: stage.title, artboards: [] } : null);
    if (!target) continue;
    if (!bucket && stage) buckets.set(stage.id, target);
    const changed = pending.some(change => change.artboardId === artboard.id || (!change.artboardId && change.stageId === target.stageId));
    target.artboards.push({ id: artboard.id, title: artboard.title, ...(changed ? { changed: true } : {}) });
    count += 1;
  }
  return [...buckets.values()].filter(bucket => bucket.artboards.length > 0);
}
