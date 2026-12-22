import type { PaseoAgentListResult } from "@getpaseo/client";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";

type Paseo = PluginHandlerContext["paseo"];

/**
 * Shared active-agent ID directory with RFC 5861 stale-while-revalidate, singleflight
 * deduplication, and live invalidation via `paseo.agents.subscribe`.
 *
 * Keeps `design-status` and `design-library.list` from paging the full daemon agent list
 * serially on every poll while still reflecting newly created/archived agents immediately.
 */
export class ActiveAgentDirectory {
  private value: { at: number; ids: Set<string> } | null = null;
  private last: Set<string> | null = null;
  private pending: Promise<Set<string> | null> | null = null;
  private generation = 0;
  private unsubscribe: (() => void) | null = null;

  constructor(private readonly options: { ttlMs?: number; now?: () => number } = {}) {}

  private watch(paseo: Paseo): void {
    if (this.unsubscribe) return;
    try {
      this.unsubscribe = paseo.agents.subscribe((update) => {
        if (!this.value) {
          this.invalidate();
          return;
        }
        if (update.kind === "remove") {
          this.value.ids.delete(update.agentId);
          this.last?.delete(update.agentId);
          return;
        }
        const agent = update.agent;
        if (!agent?.id) {
          this.invalidate();
          return;
        }
        if (agent.archivedAt) {
          this.value.ids.delete(agent.id);
          this.last?.delete(agent.id);
        } else {
          this.value.ids.add(agent.id);
          this.last?.add(agent.id);
        }
      });
    } catch {
      this.unsubscribe = () => {};
    }
  }

  invalidate(): void {
    this.generation += 1;
    this.value = null;
    this.pending = null;
  }

  list(paseo: Paseo): Promise<Set<string> | null> {
    this.watch(paseo);
    const now = this.options.now ?? Date.now;
    const ttlMs = this.options.ttlMs ?? 15_000;
    if (this.value && now() - this.value.at < ttlMs) {
      return Promise.resolve(new Set(this.value.ids));
    }
    if (this.last) {
      // Stale-while-revalidate: serve last snapshot immediately and refresh in background.
      void this.refresh(paseo).catch(() => undefined);
      return Promise.resolve(new Set(this.last));
    }
    return this.refresh(paseo);
  }

  private refresh(paseo: Paseo): Promise<Set<string> | null> {
    if (this.pending) return this.pending;
    const now = this.options.now ?? Date.now;
    const generation = this.generation;
    const task = (async (): Promise<Set<string> | null> => {
      try {
        const ids = new Set<string>();
        let cursor: string | null = null;
        for (let page = 0; page < 50; page += 1) {
          const result: PaseoAgentListResult = await paseo.agents.list({
            filter: { includeArchived: false },
            page: { limit: 200, ...(cursor ? { cursor } : {}) },
          });
          for (const entry of result.entries) {
            if (!entry.agent.archivedAt) ids.add(entry.agent.id);
          }
          const next = result.pageInfo?.nextCursor ?? null;
          if (!next || result.pageInfo?.hasMore === false) break;
          cursor = next;
        }
        this.last = new Set(ids);
        if (generation === this.generation) {
          this.value = { at: now(), ids: new Set(ids) };
        }
        return ids;
      } catch {
        return this.last ? new Set(this.last) : null;
      }
    })();
    this.pending = task;
    void task.finally(() => {
      if (this.pending === task) this.pending = null;
    });
    return task;
  }

  stop(): void {
    this.unsubscribe?.();
    this.unsubscribe = () => {};
    this.value = null;
    this.last = null;
    this.pending = null;
  }
}
