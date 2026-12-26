import pLimit from "p-limit";
import type { PaseoAgentListResult } from "@getpaseo/client";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { withTimeout } from "./timeout";

type Paseo = PluginHandlerContext["paseo"];

const MAX_CANDIDATE_PROBES = 30;
const PROBE_CONCURRENCY = 6;
const PROBE_TIMEOUT_MS = 1_500;
const PAGE_TIMEOUT_MS = 4_000;
const MAX_PROBED_CACHE = 512;

/**
 * Shared active-agent ID directory with RFC 5861 stale-while-revalidate, singleflight
 * deduplication, live invalidation via `paseo.agents.subscribe`, and direct `agents.ref(id).refresh()`
 * probing for candidate agent IDs omitted by plugin `agents.list()` (e.g. projectless workspaces).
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
  private readonly probed = new Map<string, { at: number; active: boolean }>();
  private readonly probePending = new Map<string, Promise<boolean>>();

  constructor(private readonly options: { ttlMs?: number; now?: () => number } = {}) {}

  private rememberProbe(id: string, active: boolean, at: number): void {
    this.probed.delete(id);
    this.probed.set(id, { at, active });
    if (this.probed.size > MAX_PROBED_CACHE) {
      const oldest = this.probed.keys().next().value;
      if (oldest !== undefined) this.probed.delete(oldest);
    }
  }

  private watch(paseo: Paseo): void {
    if (this.unsubscribe) return;
    const now = this.options.now ?? Date.now;
    try {
      this.unsubscribe = paseo.agents.subscribe((update) => {
        if (!this.value) {
          this.invalidate();
          return;
        }
        if (update.kind === "remove") {
          this.value.ids.delete(update.agentId);
          this.last?.delete(update.agentId);
          this.rememberProbe(update.agentId, false, now());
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
          this.rememberProbe(agent.id, false, now());
        } else {
          this.value.ids.add(agent.id);
          this.last?.add(agent.id);
          this.rememberProbe(agent.id, true, now());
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
    this.probed.clear();
    this.probePending.clear();
  }

  private listListed(paseo: Paseo): Promise<Set<string> | null> {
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
    // Always clone on resolution so concurrent singleflight callers (e.g. resolveActive().add()) never mutate a shared Set.
    return this.refresh(paseo).then(set => (set ? new Set(set) : null));
  }

  private probeOne(paseo: Paseo, id: string): Promise<boolean> {
    const existing = this.probePending.get(id);
    if (existing) return existing;
    const now = this.options.now ?? Date.now;
    const generation = this.generation;
    const task = (async (): Promise<boolean> => {
      try {
        const agents = (paseo as unknown as {
          agents?: {
            ref?: (agentId: string) => {
              refresh?: () => Promise<unknown> | unknown;
              get?: () => Promise<unknown> | unknown;
            } | null | undefined;
          };
        })?.agents;
        if (!agents || typeof agents.ref !== "function") return false;
        const handle = agents.ref(id);
        if (!handle || typeof handle !== "object") return false;
        const read = typeof handle.refresh === "function"
          ? handle.refresh
          : typeof handle.get === "function"
            ? handle.get
            : null;
        if (!read) return false;
        const raw = await withTimeout(Promise.resolve(read.call(handle)), PROBE_TIMEOUT_MS);
        // Only cache explicit active/archived agent descriptors; never negatively cache transient null/timeouts.
        if (raw && typeof raw === "object") {
          const rec = raw as Record<string, unknown>;
          const agent = (rec.agent && typeof rec.agent === "object" ? rec.agent : rec) as { archivedAt?: string | null };
          const active = !agent.archivedAt;
          if (generation === this.generation) {
            this.rememberProbe(id, active, now());
          }
          return active;
        }
        return false;
      } catch {
        // Transient timeout or transport error: do NOT poison the 15s probe cache with `active: false`.
        return false;
      }
    })();
    this.probePending.set(id, task);
    void task.finally(() => {
      if (this.probePending.get(id) === task) this.probePending.delete(id);
    });
    return task;
  }

  async resolveActive(paseo: Paseo, candidateIds?: Iterable<string>): Promise<Set<string> | null> {
    const base = await this.listListed(paseo);
    if (!base || !candidateIds) return base;

    const now = this.options.now ?? Date.now;
    const ttlMs = this.options.ttlMs ?? 15_000;
    const toProbe: string[] = [];
    const seen = new Set<string>();

    for (const rawId of candidateIds) {
      const id = typeof rawId === "string" ? rawId.trim() : "";
      if (!id || seen.has(id) || base.has(id)) continue;
      seen.add(id);
      const cached = this.probed.get(id);
      if (cached && now() - cached.at < ttlMs) {
        if (cached.active) base.add(id);
        continue;
      }
      if (toProbe.length < MAX_CANDIDATE_PROBES) {
        toProbe.push(id);
      }
    }

    if (toProbe.length > 0) {
      const limit = pLimit(PROBE_CONCURRENCY);
      const results = await Promise.all(
        toProbe.map(id => limit(async () => ({ id, active: await this.probeOne(paseo, id) }))),
      );
      for (const { id, active } of results) {
        if (active) base.add(id);
      }
    }
    return base;
  }

  list(paseo: Paseo, candidateIds?: Iterable<string>): Promise<Set<string> | null> {
    if (!candidateIds) return this.listListed(paseo);
    return this.resolveActive(paseo, candidateIds);
  }

  private refresh(paseo: Paseo): Promise<Set<string> | null> {
    if (this.pending) return this.pending;
    const now = this.options.now ?? Date.now;
    const generation = this.generation;
    const task = (async (): Promise<Set<string> | null> => {
      try {
        const ids = new Set<string>();
        let cursor: string | null = null;
        const seenCursors = new Set<string>();
        for (let page = 0; page < 50; page += 1) {
          const result: PaseoAgentListResult = await withTimeout(
            paseo.agents.list({
              filter: { includeArchived: false },
              page: { limit: 200, ...(cursor ? { cursor } : {}) },
            }),
            PAGE_TIMEOUT_MS,
          );
          for (const entry of result.entries) {
            if (!entry.agent.archivedAt) ids.add(entry.agent.id);
          }
          const next = result.pageInfo?.nextCursor ?? null;
          if (!next || result.pageInfo?.hasMore === false || seenCursors.has(next)) break;
          seenCursors.add(next);
          cursor = next;
        }
        if (generation === this.generation) {
          this.last = new Set(ids);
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
    this.generation += 1;
    this.unsubscribe?.();
    this.unsubscribe = () => {};
    this.value = null;
    this.last = null;
    this.pending = null;
    this.probed.clear();
    this.probePending.clear();
  }
}
