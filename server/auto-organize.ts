import { randomUUID } from "node:crypto";
import type { AnalyzeResult } from "../shared/analyze";
import type { NoteFields } from "../shared/schema";
import { syncSingleTaskDesignsToPool } from "./admin/board-ops";
import type { LinkStore } from "./links";
import type { WorkspaceStateBus } from "./state-bus";
import type { BoardStore } from "./store";
import { syncWorkspaceTaskStatsMetadata, type PaseoWorkspaceSyncHost } from "./workspace-sync";

/** Which fields the client filled locally on a new card; only those may be replaced by the background agent. */
export type OrganizeScope = {
  title: boolean;
  workType: boolean;
  priority: boolean;
  pool: boolean;
};

export interface AutoOrganizerDeps {
  stateBus?: WorkspaceStateBus;
  links?: LinkStore;
  launches?: {
    taskIdsForWorkspace(wsId: string): Promise<string[]>;
    records?: (opts?: { itemId?: string }) => Promise<{ records: Array<{ workspaceId: string | null }> }>;
  };
  designs?: { statusForWorkspace(wsId: string, cwdKey?: string | null): Promise<{ count: number }> };
}

export interface AutoOrganizeJob {
  projectId: string;
  itemId: string;
  scope: OrganizeScope;
  analyze: () => Promise<AnalyzeResult>;
  paseo?: PaseoWorkspaceSyncHost;
}

/** Wait for the create's write and the editor's close before paying for an agent. */
const DELAY_MS = 1_500;

/**
 * A new card is created at once from local inference; its title and metadata are refined afterwards. The job reads the
 * card again before and after the agent: a card edited meanwhile keeps what the person wrote.
 */
export class AutoOrganizer {
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly inflight = new Set<Promise<void>>();
  private stopped = false;
  constructor(
    private readonly store: BoardStore,
    private readonly deps: AutoOrganizerDeps = {},
  ) {}

  schedule(job: AutoOrganizeJob): void {
    if (this.stopped) return;
    const key = `${job.projectId}:${job.itemId}`;
    if (this.timers.has(key)) return;
    const timer = setTimeout(() => {
      this.timers.delete(key);
      if (this.stopped) return;
      const task = this.run(job).catch(() => undefined).finally(() => { this.inflight.delete(task); });
      this.inflight.add(task);
    }, DELAY_MS);
    (timer as unknown as { unref?: () => void }).unref?.();
    this.timers.set(key, timer);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    if (this.inflight.size > 0) {
      await Promise.allSettled([...this.inflight]);
    }
  }

  private async run(job: AutoOrganizeJob): Promise<void> {
    if (this.stopped) return;
    const before = await this.store.read(job.projectId).catch(() => null);
    if (this.stopped) return;
    const item = before?.items.find(entry => entry.id === job.itemId);
    if (!item || item.deletedAt) return;
    const result = await job.analyze().catch(() => null);
    if (this.stopped) return;
    if (result?.source !== "ai" || !result.suggestion) return;
    // Anything the person changed while the agent ran wins over the suggestion.
    const after = await this.store.read(job.projectId).catch(() => null);
    if (this.stopped) return;
    const current = after?.items.find(entry => entry.id === job.itemId);
    if (!current || current.deletedAt || current.revision !== item.revision) return;
    const locked = new Set(current.lockedFields ?? []);
    const suggestion = result.suggestion, task = current.kind === "task";
    const changes: Partial<NoteFields> = {};
    if (job.scope.title && !locked.has("title") && suggestion.title.trim() && suggestion.title !== current.title) {
      changes.title = suggestion.title;
    }
    if (task && job.scope.workType && !locked.has("workType") && suggestion.workType !== (current.workType ?? "requirement")) {
      changes.workType = suggestion.workType;
    }
    if (job.scope.priority && !locked.has("priority") && suggestion.priority !== current.priority) {
      changes.priority = suggestion.priority;
    }
    if (task && job.scope.pool && !locked.has("poolId") && suggestion.poolId && suggestion.poolId !== current.poolId) {
      changes.poolId = suggestion.poolId;
    }
    if (!Object.keys(changes).length) return;
    if (this.stopped) return;
    const written = await this.store.write({
      projectId: job.projectId,
      requestId: `auto-organize-${randomUUID()}`,
      operation: { type: "update", id: current.id, expectedRevision: current.revision, fields: changes },
    }).catch(() => null);
    if (!written) return;
    if (changes.poolId !== undefined && this.deps.links) {
      await syncSingleTaskDesignsToPool(this.deps.links, current.id, changes.poolId ?? null).catch(() => undefined);
    }
    const [linkIdx, launchRes] = await Promise.all([
      this.deps.links ? this.deps.links.snapshotIndex().catch(() => null) : Promise.resolve(null),
      this.deps.launches?.records ? this.deps.launches.records({ itemId: current.id }).catch(() => ({ records: [] })) : Promise.resolve({ records: [] }),
    ]);
    const affectedSpaces = new Set<string>();
    for (const wsId of linkIdx?.spacesByTask.get(current.id) ?? []) affectedSpaces.add(wsId);
    for (const rec of launchRes.records) if (rec.workspaceId) affectedSpaces.add(rec.workspaceId);
    this.deps.stateBus?.emit([...affectedSpaces, "*"], "board");
    if (job.paseo && this.deps.links && affectedSpaces.size > 0) {
      await Promise.all(
        [...affectedSpaces].map(wsId =>
          syncWorkspaceTaskStatsMetadata({
            paseo: job.paseo,
            workspaceId: wsId,
            boards: this.store,
            links: this.deps.links!,
            ...(this.deps.designs ? { designs: this.deps.designs } : {}),
            ...(this.deps.launches ? { launches: this.deps.launches } : {}),
          }).catch(() => undefined),
        ),
      );
    }
  }
}
