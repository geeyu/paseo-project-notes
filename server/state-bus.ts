import type { WorkspaceStateEvent as BaseWorkspaceStateEvent } from "../shared/reconcile";

export type StateReason = BaseWorkspaceStateEvent["reason"];

export interface WorkspaceStateEventMeta {
  originRequestId?: string;
  totals?: Record<string, number>;
}

export type WorkspaceStateEvent = BaseWorkspaceStateEvent & WorkspaceStateEventMeta;

type Listener = (event: WorkspaceStateEvent) => void;

/**
 * Lightweight in-process pub/sub bus so any mutation (board write, link change, design workflow transition,
 * or background reconciliation) immediately wakes subscribed chat footers and board/gallery views.
 */
export class WorkspaceStateBus {
  private version = 0;
  private readonly listeners = new Map<string, Set<Listener>>();

  subscribe(workspaceId: string, listener: Listener): () => void {
    const key = workspaceId.trim() || "*";
    let set = this.listeners.get(key);
    if (!set) {
      set = new Set();
      this.listeners.set(key, set);
    }
    set.add(listener);
    return () => {
      const current = this.listeners.get(key);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) this.listeners.delete(key);
    };
  }

  emit(
    targets: string | readonly string[] = "*",
    reason: StateReason = "reconciled",
    meta?: WorkspaceStateEventMeta,
  ): void {
    const list = Array.isArray(targets) ? targets : [targets];
    const normalized = new Set<string>(["*"]);
    for (const entry of list) {
      if (typeof entry === "string" && entry.trim()) normalized.add(entry.trim());
    }
    this.version += 1;
    const at = new Date().toISOString();
    const notified = new Set<Listener>();
    for (const key of normalized) {
      const set = this.listeners.get(key);
      if (!set) continue;
      const event: WorkspaceStateEvent = {
        version: this.version,
        workspaceId: key,
        reason,
        at,
        ...(meta?.originRequestId ? { originRequestId: meta.originRequestId } : {}),
        ...(meta?.totals ? { totals: meta.totals } : {}),
      };
      for (const listener of [...set]) {
        if (notified.has(listener)) continue;
        notified.add(listener);
        try {
          listener(event);
        } catch {
          /* subscriber errors must never disrupt state writes */
        }
      }
    }
  }

  emitAll(reason: StateReason = "reconciled", meta?: WorkspaceStateEventMeta): void {
    this.version += 1;
    const at = new Date().toISOString();
    const notified = new Set<Listener>();
    for (const [key, set] of this.listeners.entries()) {
      const event: WorkspaceStateEvent = {
        version: this.version,
        workspaceId: key,
        reason,
        at,
        ...(meta?.originRequestId ? { originRequestId: meta.originRequestId } : {}),
        ...(meta?.totals ? { totals: meta.totals } : {}),
      };
      for (const listener of [...set]) {
        if (notified.has(listener)) continue;
        notified.add(listener);
        try {
          listener(event);
        } catch {
          /* subscriber errors must never disrupt state writes */
        }
      }
    }
  }

  currentVersion(): number {
    return this.version;
  }

  clear(): void {
    this.listeners.clear();
  }
}
