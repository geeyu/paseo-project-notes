import type { PaseoAgentUpdate } from "@getpaseo/client";
import type { PluginHandlerContext, PluginHookContext, PluginServerContext } from "@getpaseo/plugin/server";
import type { DeferredPaseo, DeferredSend } from "./deferred-send";
import type { LaunchService } from "./launch";

type DeferredNotifier = Pick<DeferredSend, "use" | "notify">;

function agentIdFromPayload(payload: unknown): string | null {
  if (!payload || typeof payload !== "object") return null;
  const agent = (payload as { agent?: unknown }).agent;
  if (!agent || typeof agent !== "object") return null;
  const id = (agent as { id?: unknown }).id;
  return typeof id === "string" && id ? id : null;
}

/** Watches the daemon's agent stream and lifecycle hooks to wake the queued launch ledger and deferred sends. */
export function createAgentWatcher(launches: LaunchService, deferred?: DeferredNotifier) {
  // A page turning idle or ending frees its Space slot: advance the queued ledger from the daemon's event stream.
  const agentWatchers = new Map<object, () => void>();
  const watchAgents = (paseo: unknown) => {
    if (!paseo || typeof paseo !== "object" || agentWatchers.has(paseo)) return;
    if (!("agents" in paseo) || !paseo.agents || typeof paseo.agents !== "object" || !("subscribe" in paseo.agents)) return;
    const subscribe = paseo.agents.subscribe;
    if (typeof subscribe !== "function") return;
    // The host context is a validated PaseoApi; the agent stream is optional on older hosts.
    const current = paseo as PluginHandlerContext["paseo"];
    const onUpdate = (update: PaseoAgentUpdate) => {
      const status: string | undefined = update.kind === "upsert" ? update.agent.status : undefined;
      if (
        update.kind === "upsert"
        && (status === "running" || status === "initializing" || status === "waiting")
        && !update.agent.archivedAt
      ) return;
      if (update.kind === "upsert" && !update.agent.archivedAt) {
        deferred?.notify(update.agent.id, current as unknown as DeferredPaseo);
      }
      void launches.reclaimQueued(current).catch(error => console.warn(`[project-notes] woken queue failed: ${error instanceof Error ? error.message : String(error)}`));
    };
    try {
      const off = (subscribe as (handler: (update: PaseoAgentUpdate) => void) => () => void)(onUpdate);
      if (typeof off === "function") agentWatchers.set(paseo, off);
    } catch { /* Without the event stream the read paths still advance the queue. */ }
  };
  // Lifecycle hooks run even when no RPC arrives after a reload: an agent finishing wakes the queue, notifies
  // deferred sends immediately without waiting for the 5 s poll loop, and attaches the event stream.
  const attach = (server: PluginServerContext): (() => void)[] => {
    const stopHooks: (() => void)[] = [];
    if (typeof server.addHook === "function") {
      const wakeQueue = async (payload: unknown, context: PluginHookContext) => {
        try {
          watchAgents(context?.paseo);
          const agentId = agentIdFromPayload(payload);
          if (agentId) deferred?.notify(agentId, context?.paseo as unknown as DeferredPaseo);
          else deferred?.use(context?.paseo as unknown as DeferredPaseo);
          if (context?.paseo) await launches.reclaimQueued(context.paseo);
        } catch (error) {
          console.warn(`[project-notes] hook wake failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      };
      for (const name of ["agent.turn.after", "agent.close.after", "agent.archive.after"] as const) {
        try { stopHooks.push(server.addHook(name, wakeQueue)); } catch { /* Older hosts may not know this hook. */ }
      }
      const wakeDeferredOnly = async (payload: unknown, context: PluginHookContext) => {
        try {
          const agentId = agentIdFromPayload(payload);
          if (agentId) deferred?.notify(agentId, context?.paseo as unknown as DeferredPaseo);
          else deferred?.use(context?.paseo as unknown as DeferredPaseo);
        } catch (error) {
          console.warn(`[project-notes] deferred hook wake failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      };
      try { stopHooks.push(server.addHook("agent.permission.after", wakeDeferredOnly)); } catch { /* Older hosts may not know this hook. */ }
    }
    return stopHooks;
  };
  const stop = () => {
    for (const off of agentWatchers.values()) { try { off(); } catch { /* already released */ } }
    agentWatchers.clear();
  };
  return { watchAgents, attach, stop };
}
