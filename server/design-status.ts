import type { BigIntStats } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { LRUCache } from "lru-cache";
import pLimit from "p-limit";
import { manifestSchema, normalizeStages, type AttachedReportKind, type Manifest } from "../shared/canvas/design";
import { stageIdOf } from "../shared/canvas/view";
import { designRef, parseDesignRef } from "../shared/links";
import type { DesignStatus, SpaceDesignSummary } from "../shared/launch";
import { indexLaunchRecordsByItem, resolveTaskDevAgentIdsIndexed } from "./dev-agents";
import { LinkStore } from "./links";
import { pluginDataRoot } from "./store";
import { designLibraryRoot, listDesignsForKeys, needsDevSyncFor, readDesignMeta, readDesignState } from "./design-library";
import { listCachedDesignRootKeysForRoot } from "./design-library/paths";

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
  const dir = join(pluginDataRoot(), "launches");
  const files = await readdir(dir).catch(() => [] as string[]);
  const records: LaunchAgentRecordLite[] = [];
  const limit = pLimit(12);
  await Promise.all(files.filter(file => file.endsWith(".json")).map(file => limit(async () => {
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
  })));
  return records;
}

export interface DesignStatusServiceOptions {
  /** Designs library root; defaults to the flat library under `$PASEO_HOME`. */
  root?: () => string;
  noteLaunchRecords?: () => Promise<LaunchAgentRecordLite[]>;
  links?: LinkStore;
}

export interface DesignStatusOptions {
  /**
   * Live non-archived agent ids, or a lazy loader called only when a design actually needs
   * dev-sync checking; null/undefined trusts launch records as-is.
   */
  activeAgentIds?: ReadonlySet<string> | ((candidateIds?: readonly string[]) => Promise<ReadonlySet<string> | null>) | null;
}

/**
 * Design status per note, read straight from the flat library and its ownership metadata.
 * Anything unavailable — no folder, no slug, unreadable manifest — is null, never an error.
 */
export class DesignStatusService {
  private readonly root: () => string;
  private readonly noteLaunchRecords: () => Promise<LaunchAgentRecordLite[]>;
  private readonly links: LinkStore;

  constructor(options: DesignStatusServiceOptions = {}) {
    this.root = options.root ?? (() => designLibraryRoot());
    this.noteLaunchRecords = options.noteLaunchRecords ?? defaultNoteLaunchRecords;
    this.links = options.links ?? new LinkStore();
  }

  /** Newest design attached directly to a Paseo Space (via links.json or legacy cwd hash), independent of tasks. */
  async statusForWorkspace(
    workspaceId: string,
    cwdDesignKey?: string | null,
  ): Promise<{ design: SpaceDesignSummary | null; count: number; totalOpenDecisions?: number }> {
    const root = this.root();
    const linkIndex = await this.links.snapshotIndex().catch(() => null);
    const linkedRefs = new Set<string>(linkIndex?.designsBySpace.get(workspaceId) ?? []);
    const keys = new Set<string>();
    for (const ref of linkedRefs) {
      const parsed = parseDesignRef(ref);
      if (parsed) keys.add(parsed.key);
    }
    if (cwdDesignKey) keys.add(cwdDesignKey);
    if (!keys.size) return { design: null, count: 0, totalOpenDecisions: 0 };
    const [entries, meta] = await Promise.all([
      listDesignsForKeys([...keys], { root }).catch(() => []),
      readDesignMeta().catch(() => ({} as Record<string, { archived?: boolean }>)),
    ]);
    const matched = entries.filter(entry => {
      if (entry.key === "reports") return false;
      const ref = designRef(entry.key, entry.slug);
      if (meta[ref]?.archived) return false;
      return linkedRefs.has(ref) || (Boolean(cwdDesignKey) && entry.key === cwdDesignKey);
    });
    if (!matched.length) return { design: null, count: 0, totalOpenDecisions: 0 };
    const states = await Promise.all(
      matched.map(entry => readDesignState(join(root, entry.key, entry.slug)).catch(() => null)),
    );
    const newest = matched[0]!;
    const state = states[0] ?? null;
    let totalOpenDecisions = 0;
    for (const s of states) {
      if (!s) continue;
      totalOpenDecisions += s.workflow.decisions.filter(decision => decision.status === "open").length;
    }
    return {
      count: matched.length,
      totalOpenDecisions,
      design: {
        key: newest.key,
        slug: newest.slug,
        title: newest.title,
        ...(state ? {
          lifecycleState: state.workflow.state,
          activeBaseline: state.workflow.activeBaseline,
          workingVersion: state.workflow.workingVersion,
          openDecisions: state.workflow.decisions.filter(decision => decision.status === "open").length,
          openComments: state.openComments,
          needsDevSync: false,
          ...(state.workflow.lastActor ? { lastActor: state.workflow.lastActor } : {}),
        } : {}),
      },
    };
  }

  async status(itemIds: readonly string[], options: DesignStatusOptions = {}): Promise<Record<string, DesignStatus | null>> {
    const ids = [...new Set(itemIds.filter(id => typeof id === "string" && id.length > 0))].slice(0, MAX_ITEMS);
    const result: Record<string, DesignStatus | null> = {};
    for (const id of ids) result[id] = null;
    if (!ids.length) return result;
    const root = this.root();
    const [meta, linkIndex, existingRootKeys] = await Promise.all([
      readDesignMeta().catch(() => ({} as Record<string, { noteId?: string | null }>)),
      this.links.snapshotIndex().catch(() => null),
      listCachedDesignRootKeysForRoot(root).catch(() => null),
    ]);
    const requested = new Set(ids);
    const keys = new Set<string>();
    const addKeyIfPresent = (key: string) => {
      if (!existingRootKeys || existingRootKeys.has(key)) keys.add(key);
    };
    const linkedRefsByTask = new Map<string, Set<string>>();
    for (const id of ids) {
      addKeyIfPresent(`note-${id}`);
      const linked = linkIndex?.designsByTask.get(id) ?? [];
      if (linked.length) {
        const set = new Set<string>();
        for (const item of linked) {
          set.add(item.designId);
          const parsed = parseDesignRef(item.designId);
          if (parsed) addKeyIfPresent(parsed.key);
        }
        linkedRefsByTask.set(id, set);
      }
    }
    for (const [metaKey, entry] of Object.entries(meta)) {
      const key = metaKey.split("/")[0]!;
      const noteId = entry.noteId !== undefined ? entry.noteId : (/^note-(.+)$/.exec(key)?.[1] ?? null);
      if (noteId && requested.has(noteId)) addKeyIfPresent(key);
    }
    if (keys.size === 0) return result;
    const entries = await listDesignsForKeys([...keys], { root }).catch(() => []);
    let resolvedActiveAgentIds: ReadonlySet<string> | null | undefined =
      typeof options.activeAgentIds === "function" ? undefined : (options.activeAgentIds ?? null);
    let activeAgentIdsInFlight: Promise<ReadonlySet<string> | null> | null = null;
    const loadActiveAgentIds = async (records: readonly LaunchAgentRecordLite[]): Promise<ReadonlySet<string> | null> => {
      if (resolvedActiveAgentIds !== undefined) return resolvedActiveAgentIds;
      if (typeof options.activeAgentIds !== "function") return null;
      if (!activeAgentIdsInFlight) {
        const candidates = [
          ...new Set(
            records
              .filter(
                r =>
                  !r.archivedAt
                  && typeof r.agentId === "string"
                  && r.agentId.trim().length > 0
                  && (!r.itemId || requested.has(r.itemId)),
              )
              .map(r => r.agentId!.trim()),
          ),
        ];
        activeAgentIdsInFlight = options.activeAgentIds(candidates).then(
          value => { resolvedActiveAgentIds = value ?? null; return resolvedActiveAgentIds; },
          () => { resolvedActiveAgentIds = null; return null; },
        );
      }
      return activeAgentIdsInFlight;
    };
    const belongsToTask = (entry: { key: string; slug: string }, taskId: string): boolean => {
      const ref = designRef(entry.key, entry.slug);
      if (linkedRefsByTask.get(taskId)?.has(ref)) return true;
      const explicit = meta[ref]?.noteId;
      if (explicit !== undefined) return explicit === taskId;
      return (/^note-(.+)$/.exec(entry.key)?.[1] ?? null) === taskId;
    };
    let launchRecordsPromise: Promise<{ records: LaunchAgentRecordLite[]; byItem: Map<string, LaunchAgentRecordLite[]> }> | null = null;
    const loadRecords = (): Promise<{ records: LaunchAgentRecordLite[]; byItem: Map<string, LaunchAgentRecordLite[]> }> => {
      launchRecordsPromise ??= this.noteLaunchRecords()
        .catch(() => [] as LaunchAgentRecordLite[])
        .then(records => ({ records, byItem: indexLaunchRecordsByItem(records) }));
      return launchRecordsPromise;
    };
    const idLimit = pLimit(8);
    const designLimit = pLimit(12);
    await Promise.all(ids.map(id => idLimit(async () => {
      const owned = entries.filter(candidate => belongsToTask(candidate, id));
      if (!owned.length) return;
      let activeImplementationAgentIds: string[] | null = null;
      const details = await Promise.all(owned.map(entry => designLimit(async () => {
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
            ...(state.workflow.lastActor ? { lastActor: state.workflow.lastActor } : {}),
            ...(state.workflow.delivery !== undefined ? { delivery: state.workflow.delivery } : {}),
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
          // Only query launch records & active daemon agents when an active baseline exists to check dev sync against.
          if (state.workflow.activeBaseline) {
            if (activeImplementationAgentIds === null) {
              const { records, byItem } = await loadRecords();
              const activeIds = await loadActiveAgentIds(records);
              activeImplementationAgentIds = resolveTaskDevAgentIdsIndexed(byItem, id, activeIds);
            }
            detail.needsDevSync = needsDevSyncFor(state.workflow, activeImplementationAgentIds);
          } else {
            detail.needsDevSync = false;
          }
        }
        return detail;
      })));
      const newest = owned[0]!;
      const top = details[0]!;
      result[id] = {
        branch: null,
        commit: newest.lastCommit,
        updatedAt: newest.updatedAt,
        key: newest.key,
        ...top,
        designs: details,
      };
    })));
    return result;
  }
}

type PendingChange = { artboardId?: string; stageId?: string };

const manifestCache = new LRUCache<string, { key: string; manifest: Manifest | null }>({ max: 500 });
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
