import { LRUCache } from "lru-cache";
import pLimit from "p-limit";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { paseoHostGateway, type PaseoHostGateway } from "./paseo-host-gateway";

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
  private readonly probed: LRUCache<string, boolean>;
  private readonly probePending = new Map<string, Promise<boolean>>();
  private readonly gateway: PaseoHostGateway;

  constructor(private readonly options: { ttlMs?: number; now?: () => number; gateway?: PaseoHostGateway } = {}) {
    const ttl = options.ttlMs ?? 15_000;
    this.gateway = options.gateway ?? paseoHostGateway;
    this.probed = new LRUCache<string, boolean>({
      max: MAX_PROBED_CACHE,
      ...(ttl > 0 ? { ttl, ttlResolution: 0 } : {}),
      ...(options.now ? { perf: { now: options.now } } : {}),
    });
  }

  private rememberProbe(id: string, active: boolean): void {
    this.probed.set(id, active);
  }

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
          this.rememberProbe(update.agentId, false);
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
          this.rememberProbe(agent.id, false);
        } else {
          this.value.ids.add(agent.id);
          this.last?.add(agent.id);
          this.rememberProbe(agent.id, true);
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
    const generation = this.generation;
    const task = (async (): Promise<boolean> => {
      const probed = await this.gateway.probeAgentActive(paseo, id, { timeoutMs: PROBE_TIMEOUT_MS });
      // Only cache explicit active/archived agent descriptors; never negatively cache transient null/timeouts.
      if (probed !== null) {
        if (generation === this.generation) {
          this.rememberProbe(id, probed);
        }
        return probed;
      }
      return false;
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

    const ttlMs = this.options.ttlMs ?? 15_000;
    const toProbe: string[] = [];
    const seen = new Set<string>();

    for (const rawId of candidateIds) {
      const id = typeof rawId === "string" ? rawId.trim() : "";
      if (!id || seen.has(id) || base.has(id)) continue;
      seen.add(id);
      const cached = ttlMs > 0 ? this.probed.get(id) : undefined;
      if (cached !== undefined) {
        if (cached) base.add(id);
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
    const task = this.gateway
      .listAgents(paseo, {
        includeArchived: false,
        paginate: true,
        maxPages: 50,
        pageLimit: 200,
        timeoutMs: PAGE_TIMEOUT_MS,
      })
      .then((listed): Set<string> | null => {
        if (!listed.ok) {
          return this.last ? new Set(this.last) : null;
        }
        const ids = new Set<string>();
        for (const agent of listed.agents) {
          if (!agent.archivedAt) ids.add(agent.id);
        }
        if (generation === this.generation) {
          this.last = new Set(ids);
          this.value = { at: now(), ids: new Set(ids) };
        }
        return ids;
      })
      .catch(() => (this.last ? new Set(this.last) : null));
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
