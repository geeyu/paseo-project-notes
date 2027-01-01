import { dirname, join } from "node:path";
import pLimit from "p-limit";
import { normalizeStages, type AttachedReportKind, type Stage } from "../shared/canvas/design";
import { stageIdOf } from "../shared/canvas/view";
import { designRef, parseDesignRef } from "../shared/links";
import type { DesignStatus, SpaceDesignSummary } from "../shared/launch";
import { indexLaunchRecordsByItem, resolveTaskDevAgentIdsIndexed } from "./dev-agents";
import { LaunchStore } from "./launch-store";
import { LinkStore } from "./links";
import { pluginDataRoot } from "./store";
import { designLibraryRoot, needsDevSyncFor, readDesignMeta } from "./design-library";
import { listDesignsWithMetaForKeysInRoot } from "./design-library/meta";
import { listCachedDesignRootKeysForRoot } from "./design-library/paths";
import type { DesignManifestData } from "./report/types";

const MAX_ITEMS = 100;
const MAX_STAGE_ARTBOARDS = 24;
const MAX_STAGE_REPORTS = 10;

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

async function defaultNoteLaunchRecords(dbRoot?: string): Promise<LaunchAgentRecordLite[]> {
  try {
    const store = new LaunchStore(join(dbRoot ?? pluginDataRoot(), "launches"));
    const records = await store.listAll();
    return records.map(record => ({
      itemId: text(record.itemId),
      agentId: text(record.agentId),
      workflowStage: text(record.workflowStage),
      archivedAt: text(record.archivedAt),
      stage: text(record.stage),
      bound: record.bound === true,
    }));
  } catch {
    return [];
  }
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
    this.links = options.links ?? new LinkStore();
    this.noteLaunchRecords = options.noteLaunchRecords
      ?? (() => defaultNoteLaunchRecords(options.links ? dirname(options.links.file) : undefined));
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
    const [bundles, meta] = await Promise.all([
      listDesignsWithMetaForKeysInRoot(root, [...keys]).catch(() => []),
      readDesignMeta().catch(() => ({} as Record<string, { archived?: boolean }>)),
    ]);
    const matched = bundles.filter(bundle => {
      const { entry } = bundle;
      if (entry.key === "reports") return false;
      const ref = designRef(entry.key, entry.slug);
      if (meta[ref]?.archived) return false;
      return linkedRefs.has(ref) || (Boolean(cwdDesignKey) && entry.key === cwdDesignKey);
    });
    if (!matched.length) return { design: null, count: 0, totalOpenDecisions: 0 };
    const newest = matched[0]!;
    let totalOpenDecisions = 0;
    for (const bundle of matched) {
      totalOpenDecisions += bundle.state.workflow.decisions.filter(decision => decision.status === "open").length;
    }
    return {
      count: matched.length,
      totalOpenDecisions,
      design: {
        key: newest.entry.key,
        slug: newest.entry.slug,
        title: newest.entry.title,
        lifecycleState: newest.state.workflow.state,
        activeBaseline: newest.state.workflow.activeBaseline,
        workingVersion: newest.state.workflow.workingVersion,
        openDecisions: newest.state.workflow.decisions.filter(decision => decision.status === "open").length,
        openComments: newest.state.openComments,
        needsDevSync: false,
        ...(newest.state.workflow.lastActor ? { lastActor: newest.state.workflow.lastActor } : {}),
      },
    };
  }

  async status(itemIds: readonly string[], options: DesignStatusOptions = {}): Promise<Record<string, DesignStatus | null>> {
    const ids = [...new Set(itemIds.filter(id => typeof id === "string" && id.length > 0))].slice(0, MAX_ITEMS);
    const result: Record<string, DesignStatus | null> = {};
    for (const id of ids) result[id] = null;
    if (!ids.length) return result;
    const root = this.root();
    const [linkIndex, existingRootKeys] = await Promise.all([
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
    if (keys.size === 0) return result;
    // Single-pass load sharing `readJsonCached` + `readDesignManifestCached` WeakMap caches (zero duplicate stat() calls).
    const bundles = await listDesignsWithMetaForKeysInRoot(root, [...keys]).catch(() => []);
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
      const owned = bundles.filter(candidate => belongsToTask(candidate.entry, id));
      if (!owned.length) return;
      let activeImplementationAgentIds: string[] | null = null;
      const details = await Promise.all(owned.map(bundle => designLimit(async () => {
        const { entry, manifest, state } = bundle;
        const detail: NonNullable<DesignStatus["designs"]>[number] = {
          key: entry.key,
          slug: entry.slug,
          title: entry.title,
          lifecycleState: state.workflow.state,
          activeBaseline: state.workflow.activeBaseline,
          workingVersion: state.workflow.workingVersion,
          openDecisions: state.workflow.decisions.filter(decision => decision.status === "open").length,
          openComments: state.openComments,
          reportCount: state.reports.length,
          ...(state.workflow.lastActor ? { lastActor: state.workflow.lastActor } : {}),
          ...(state.workflow.delivery !== undefined ? { delivery: state.workflow.delivery } : {}),
        };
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
        return detail;
      })));
      const newest = owned[0]!.entry;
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

function stageArtboardsOf(
  manifest: DesignManifestData | null,
  pending: readonly PendingChange[],
): NonNullable<DesignStatus["stageArtboards"]> {
  if (!manifest || manifest.artboards.length === 0) return [];
  const stages = normalizeStages({
    stages: manifest.stages?.map((stage, idx) => ({
      id: stage.id,
      title: stage.title,
      kind: (stage.kind as Stage["kind"]) ?? "custom",
      order: stage.order ?? idx,
    })),
    artboards: manifest.artboards.map(artboard => ({
      id: artboard.id,
      title: artboard.title,
      file: artboard.file,
      width: artboard.width ?? 1440,
      ...(artboard.group ? { group: artboard.group } : {}),
      ...(artboard.stageId ? { stageId: artboard.stageId } : {}),
    })),
  });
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
