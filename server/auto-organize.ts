import { randomUUID } from "node:crypto";
import type { AnalyzeResult } from "../shared/analyze";
import type { NoteFields } from "../shared/schema";
import type { BoardStore } from "./store";

/** Which fields the client filled locally on a new card; only those may be replaced by the background agent. */
export type OrganizeScope = {
  title: boolean;
  workType: boolean;
  priority: boolean;
  pool: boolean;
};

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
  constructor(private readonly store: BoardStore) {}

  schedule(job: { projectId: string; itemId: string; scope: OrganizeScope; analyze: () => Promise<AnalyzeResult> }): void {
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

  private async run(job: { projectId: string; itemId: string; scope: OrganizeScope; analyze: () => Promise<AnalyzeResult> }): Promise<void> {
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
    const suggestion = result.suggestion, task = current.kind === "task";
    const changes: Partial<NoteFields> = {};
    if (job.scope.title && suggestion.title.trim() && suggestion.title !== current.title) changes.title = suggestion.title;
    if (task && job.scope.workType && suggestion.workType !== (current.workType ?? "requirement")) changes.workType = suggestion.workType;
    if (job.scope.priority && suggestion.priority !== current.priority) changes.priority = suggestion.priority;
    if (task && job.scope.pool && suggestion.poolId && suggestion.poolId !== current.poolId) changes.poolId = suggestion.poolId;
    if (!Object.keys(changes).length) return;
    if (this.stopped) return;
    await this.store.write({
      projectId: job.projectId,
      requestId: `auto-organize-${randomUUID()}`,
      operation: { type: "update", id: current.id, expectedRevision: current.revision, fields: changes },
    }).catch(() => undefined);
  }
}
