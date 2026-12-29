import { LRUCache } from "lru-cache";
import {
  captureAgentIdentityFromLabels,
  classifyAgentIdentity,
  type CachedAgentIdentity,
  type PaseoHostLike,
  type ResolvedAgentIdentity,
} from "../paseo-host-gateway";

export interface TrackedWorkspaceEntry {
  latestAgentId: string | null;
  recentAgents: LRUCache<string, true>;
}

export interface HookAgentIdentityInput {
  id?: string | null;
  background?: boolean;
  parentAgentId?: string | null;
  labels?: Record<string, string>;
  metadata?: Record<string, unknown> | null;
}

const MAX_SEEN_WORKSPACES = 128;
const MAX_RECENT_AGENTS_PER_WS = 8;
const MAX_PENDING_PERMISSION_AGENTS = 256;
const MAX_AGENT_IDENTITY_CACHE = 512;

/**
 * Bounded in-process runtime session state extracted from `createPluginContainer`:
 * tracks observed active Spaces (including projectless Spaces omitted by plugin `workspaces.list()`),
 * recent agents per Space, optimistic pending permission counts, cached hook agent identities,
 * and last-seen Paseo host handles for background outbox draining.
 */
export class RuntimeSessionTracker {
  readonly trackedWorkspaces = new LRUCache<string, TrackedWorkspaceEntry>({
    max: MAX_SEEN_WORKSPACES,
  });

  readonly pendingPermissionAgentsByWorkspace = new Map<string, Set<string>>();

  readonly pendingPermissionRequestsByAgent: LRUCache<string, Set<string>>;

  private readonly agentIdentityByAgentId = new LRUCache<string, CachedAgentIdentity>({
    max: MAX_AGENT_IDENTITY_CACHE,
  });

  private readonly paseoByWorkspace = new LRUCache<string, PaseoHostLike>({
    max: MAX_SEEN_WORKSPACES,
  });

  private latestHost: PaseoHostLike | null = null;
  private deferredSyncPending = false;

  constructor() {
    this.pendingPermissionRequestsByAgent = new LRUCache<string, Set<string>>({
      max: MAX_PENDING_PERMISSION_AGENTS,
      dispose: (_reqs, agentId) => {
        for (const [wsId, wsAgents] of this.pendingPermissionAgentsByWorkspace.entries()) {
          if (wsAgents.delete(agentId) && wsAgents.size === 0) {
            this.pendingPermissionAgentsByWorkspace.delete(wsId);
          }
        }
      },
    });
  }

  latestAgentOf(wsId: string): string | null {
    return this.trackedWorkspaces.peek(wsId)?.latestAgentId ?? null;
  }

  trackWorkspace(wsId: string | null | undefined, agentId?: string | null): void {
    const clean = typeof wsId === "string" ? wsId.trim() : "";
    if (!clean || clean === "*" || clean.startsWith("pn:")) return;
    let entry = this.trackedWorkspaces.get(clean);
    if (!entry) {
      entry = {
        latestAgentId: null,
        recentAgents: new LRUCache<string, true>({ max: MAX_RECENT_AGENTS_PER_WS }),
      };
      this.trackedWorkspaces.set(clean, entry);
    }
    const cleanAgent = typeof agentId === "string" ? agentId.trim() : "";
    if (cleanAgent) {
      entry.latestAgentId = cleanAgent;
      entry.recentAgents.set(cleanAgent, true);
    }
  }

  untrackAgent(wsId: string | null | undefined, agentId: string | null | undefined): void {
    const cleanWs = typeof wsId === "string" ? wsId.trim() : "";
    const cleanAg = typeof agentId === "string" ? agentId.trim() : "";
    if (!cleanWs || !cleanAg) return;
    const entry = this.trackedWorkspaces.peek(cleanWs);
    if (!entry) return;
    entry.recentAgents.delete(cleanAg);
    if (entry.latestAgentId === cleanAg) {
      entry.latestAgentId = entry.recentAgents.keys().next().value ?? null;
    }
  }

  untrackWorkspace(wsId: string | null | undefined): void {
    const clean = typeof wsId === "string" ? wsId.trim() : "";
    if (!clean) return;
    this.trackedWorkspaces.delete(clean);
    this.paseoByWorkspace.delete(clean);
  }

  knownAgentsForWorkspace(workspaceId: string): string[] {
    const ids = new Set<string>();
    const tracked = this.trackedWorkspaces.peek(workspaceId);
    if (tracked?.latestAgentId) ids.add(tracked.latestAgentId);
    if (tracked) {
      for (const id of tracked.recentAgents.keys()) ids.add(id);
    }
    const pending = this.pendingPermissionAgentsByWorkspace.get(workspaceId);
    if (pending) {
      for (const id of pending) ids.add(id);
    }
    return [...ids];
  }

  rememberAgentIdentity(
    agentId: string | null | undefined,
    labels: Readonly<Record<string, string>> | null | undefined,
  ): void {
    const cleanId = typeof agentId === "string" ? agentId.trim() : "";
    if (!cleanId || !labels) return;
    this.agentIdentityByAgentId.set(cleanId, captureAgentIdentityFromLabels(labels));
  }

  resolveAgentIdentity(agent: HookAgentIdentityInput): ResolvedAgentIdentity {
    const cached = typeof agent.id === "string" ? this.agentIdentityByAgentId.get(agent.id) : undefined;
    return classifyAgentIdentity(agent, cached);
  }

  clearAgentIdentity(agentId: string): void {
    this.agentIdentityByAgentId.delete(agentId);
  }

  countWorkspacePendingPermissions(workspaceId: string): number {
    const agents = this.pendingPermissionAgentsByWorkspace.get(workspaceId);
    if (!agents || agents.size === 0) return 0;
    let total = 0;
    for (const id of [...agents]) {
      const reqs = this.pendingPermissionRequestsByAgent.get(id);
      if (!reqs || reqs.size === 0) {
        agents.delete(id);
        continue;
      }
      total += reqs.size;
    }
    if (agents.size === 0) this.pendingPermissionAgentsByWorkspace.delete(workspaceId);
    return total;
  }

  clearWorkspacePendingPermissions(workspaceId: string): void {
    const wsAgents = this.pendingPermissionAgentsByWorkspace.get(workspaceId);
    if (!wsAgents) return;
    for (const agId of wsAgents) this.pendingPermissionRequestsByAgent.delete(agId);
    this.pendingPermissionAgentsByWorkspace.delete(workspaceId);
  }

  /**
   * Records the latest observed Paseo host instance (globally and per workspace).
   * Returns `true` when callers should immediately wake deferred outbox handlers.
   */
  rememberPaseoHost(paseo: unknown, workspaceId?: string | null): boolean {
    if (!paseo || typeof paseo !== "object") return false;
    const host = paseo as PaseoHostLike;
    const hadHost = this.latestHost !== null;
    const hostChanged = this.latestHost !== host;
    this.latestHost = host;
    const cleanWs = typeof workspaceId === "string" ? workspaceId.trim() : "";
    if (cleanWs && cleanWs !== "*") {
      this.paseoByWorkspace.set(cleanWs, host);
    } else if (hostChanged && this.paseoByWorkspace.size > 0) {
      for (const key of [...this.paseoByWorkspace.keys()]) {
        this.paseoByWorkspace.set(key, host);
      }
    }
    if (!hadHost || this.deferredSyncPending) {
      this.deferredSyncPending = false;
      return true;
    }
    return false;
  }

  markDeferredHostSync(): void {
    this.deferredSyncPending = true;
  }

  getPaseoForWorkspace(workspaceId: string): PaseoHostLike | null {
    return this.latestHost ?? this.paseoByWorkspace.get(workspaceId) ?? null;
  }

  clear(): void {
    this.pendingPermissionRequestsByAgent.clear();
    this.pendingPermissionAgentsByWorkspace.clear();
    this.agentIdentityByAgentId.clear();
    this.trackedWorkspaces.clear();
    this.paseoByWorkspace.clear();
    this.latestHost = null;
    this.deferredSyncPending = false;
  }
}
