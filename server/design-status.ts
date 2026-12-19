import type { BigIntStats } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { manifestSchema, normalizeStages, type AttachedReportKind, type Manifest } from "../shared/canvas/design";
import { stageIdOf } from "../shared/canvas/view";
import type { DesignStatus } from "../shared/launch";
import { resolveTaskDevAgentIds } from "./dev-agents";
import { daemonHome } from "./steerable-providers";
import { designLibraryRoot, listDesignsForKeys, needsDevSyncFor, readDesignMeta, readDesignState } from "./design-library";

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
  /** Designs library root; defaults to the flat library under `$PASEO_HOME`. */
  root?: () => string;
  noteLaunchRecords?: () => Promise<LaunchAgentRecordLite[]>;
}

export interface DesignStatusOptions {
  /** Live non-archived agent ids; null/undefined trusts launch records as-is. */
  activeAgentIds?: ReadonlySet<string> | null;
}

/**
 * Design status per note, read straight from the flat library and its ownership metadata.
 * Anything unavailable — no folder, no slug, unreadable manifest — is null, never an error.
 */
export class DesignStatusService {
  private readonly root: () => string;
  private readonly noteLaunchRecords: () => Promise<LaunchAgentRecordLite[]>;

  constructor(options: DesignStatusServiceOptions = {}) {
    this.root = options.root ?? (() => designLibraryRoot());
    this.noteLaunchRecords = options.noteLaunchRecords ?? defaultNoteLaunchRecords;
  }

  async status(itemIds: readonly string[], options: DesignStatusOptions = {}): Promise<Record<string, DesignStatus | null>> {
    const ids = [...new Set(itemIds.filter(id => typeof id === "string" && id.length > 0))].slice(0, MAX_ITEMS);
    const result: Record<string, DesignStatus | null> = {};
    for (const id of ids) result[id] = null;
    if (!ids.length) return result;
    const root = this.root();
    const meta = await readDesignMeta().catch(() => ({} as Record<string, { noteId?: string | null }>));
    const requested = new Set(ids);
    const keys = new Set<string>();
    for (const id of ids) keys.add(`note-${id}`);
    for (const [metaKey, entry] of Object.entries(meta)) {
      const key = metaKey.split("/")[0]!;
      const noteId = entry.noteId !== undefined ? entry.noteId : (/^note-(.+)$/.exec(key)?.[1] ?? null);
      if (noteId && requested.has(noteId)) keys.add(key);
    }
    const entries = await listDesignsForKeys([...keys], { root }).catch(() => []);
    const activeAgentIds = options.activeAgentIds ?? null;
    const noteIdOf = (entry: { key: string; slug: string }): string | null => {
      const explicit = meta[`${entry.key}/${entry.slug}`]?.noteId;
      if (explicit !== undefined) return explicit;
      return /^note-(.+)$/.exec(entry.key)?.[1] ?? null;
    };
    let launchRecords: LaunchAgentRecordLite[] | null = null;
    for (const id of ids) {
      const owned = entries.filter(candidate => noteIdOf(candidate) === id);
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
          activeImplementationAgentIds ??= resolveTaskDevAgentIds(await records(), id, activeAgentIds);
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

const manifestCache = new Map<string, { key: string; manifest: Manifest | null }>();
const manifestStatKey = (info: BigIntStats) => `${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;

async function readManifestFile(dir: string): Promise<Manifest | null> {
  const file = join(dir, "design.json");
  try {
    const info = await stat(file, { bigint: true });
    const key = manifestStatKey(info);
    const cached = manifestCache.get(file);
    if (cached?.key === key) return cached.manifest;
    const parsed = manifestSchema.safeParse(JSON.parse(await readFile(file, "utf8")));
    const manifest = parsed.success ? parsed.data : null;
    manifestCache.set(file, { key, manifest });
    return manifest;
  } catch {
    manifestCache.delete(file);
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
