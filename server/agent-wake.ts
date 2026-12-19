import type { PaseoAgentUpdate } from "@getpaseo/client";
import type { PluginHandlerContext, PluginHookContext, PluginServerContext } from "@getpaseo/plugin/server";
import type { LaunchService } from "./launch";

/** Watches the daemon's agent stream and lifecycle hooks to wake the queued launch ledger. */
export function createAgentWatcher(launches: LaunchService) {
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
      if (update.kind === "upsert" && (update.agent.status === "running" || update.agent.status === "initializing") && !update.agent.archivedAt) return;
      void launches.reclaimQueued(current).catch(error => console.warn(`[project-notes] woken queue failed: ${error instanceof Error ? error.message : String(error)}`));
    };
    try {
      const off = (subscribe as (handler: (update: PaseoAgentUpdate) => void) => () => void)(onUpdate);
      if (typeof off === "function") agentWatchers.set(paseo, off);
    } catch { /* Without the event stream the read paths still advance the queue. */ }
  };
  // Lifecycle hooks run even when no RPC arrives after a reload: an agent finishing wakes the queue and attaches the
  // event stream; the RPC handlers keep watchAgents as a fallback for hosts without lifecycle hooks.
  const attach = (server: PluginServerContext): (() => void)[] => {
    const stopHooks: (() => void)[] = [];
    if (typeof server.addHook === "function") {
      const wakeQueue = async (_payload: unknown, context: PluginHookContext) => {
        try {
          watchAgents(context?.paseo);
          if (context?.paseo) await launches.reclaimQueued(context.paseo);
        } catch (error) {
          console.warn(`[project-notes] hook wake failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      };
      for (const name of ["agent.turn.after", "agent.close.after", "agent.archive.after"] as const) {
        try { stopHooks.push(server.addHook(name, wakeQueue)); } catch { /* Older hosts may not know this hook. */ }
      }
    }
    return stopHooks;
  };
  const stop = () => {
    for (const off of agentWatchers.values()) { try { off(); } catch { /* already released */ } }
    agentWatchers.clear();
  };
  return { watchAgents, attach, stop };
}
