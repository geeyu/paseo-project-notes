import { randomUUID } from "node:crypto";
import type { AnalyzeResult } from "../shared/analyze";
import type { NoteFields } from "../shared/schema";
import type { BoardStore } from "./store";

/** Which fields the client filled locally on a new card; only those may be replaced by the background agent. */
export type OrganizeScope = {
  title: boolean;
  workType: boolean;
  priority: boolean;
  tags: boolean;
  pool: boolean;
  module: boolean;
};

/** Wait for the create's write and the editor's close before paying for an agent. */
const DELAY_MS = 1_500;

/**
 * A new card is created at once from local inference; its title and metadata are refined afterwards. The job reads the
 * card again before and after the agent: a card edited meanwhile keeps what the person wrote.
 */
export class AutoOrganizer {
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  constructor(private readonly store: BoardStore) {}

  schedule(job: { projectId: string; itemId: string; scope: OrganizeScope; analyze: () => Promise<AnalyzeResult> }): void {
    const key = `${job.projectId}:${job.itemId}`;
    if (this.timers.has(key)) return;
    const timer = setTimeout(() => { this.timers.delete(key); void this.run(job); }, DELAY_MS);
    (timer as unknown as { unref?: () => void }).unref?.();
    this.timers.set(key, timer);
  }

  stop(): void {
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }

  private async run(job: { projectId: string; itemId: string; scope: OrganizeScope; analyze: () => Promise<AnalyzeResult> }): Promise<void> {
    const before = await this.store.read(job.projectId).catch(() => null);
    const item = before?.items.find(entry => entry.id === job.itemId);
    if (!item || item.deletedAt) return;
    const result = await job.analyze().catch(() => null);
    if (result?.source !== "ai" || !result.suggestion) return;
    // Anything the person changed while the agent ran wins over the suggestion.
    const after = await this.store.read(job.projectId).catch(() => null);
    const current = after?.items.find(entry => entry.id === job.itemId);
    if (!current || current.deletedAt || current.revision !== item.revision) return;
    const suggestion = result.suggestion, task = current.kind === "task";
    const changes: Partial<NoteFields> = {};
    if (job.scope.title && suggestion.title.trim() && suggestion.title !== current.title) changes.title = suggestion.title;
    if (task && job.scope.workType && suggestion.workType !== (current.workType ?? "requirement")) changes.workType = suggestion.workType;
    if (job.scope.priority && suggestion.priority !== current.priority) changes.priority = suggestion.priority;
    if (job.scope.tags && suggestion.tags.length && suggestion.tags.join("\u0000") !== (current.tags ?? []).join("\u0000")) changes.tags = suggestion.tags;
    if (task && job.scope.pool && suggestion.poolId && suggestion.poolId !== current.poolId) changes.poolId = suggestion.poolId;
    if (task && job.scope.module && suggestion.moduleId && suggestion.moduleId !== current.moduleId) changes.moduleId = suggestion.moduleId;
    if (!Object.keys(changes).length) return;
    await this.store.write({
      projectId: job.projectId,
      requestId: `auto-organize-${randomUUID()}`,
      operation: { type: "update", id: current.id, expectedRevision: current.revision, fields: changes },
    }).catch(() => undefined);
  }
}
