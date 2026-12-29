import type { PaseoAgentUpdate } from "@getpaseo/client";
import type { PluginHandlerContext, PluginHookContext, PluginServerContext } from "@getpaseo/plugin/server";
import type { DeferredSend } from "./deferred-send";
import type { LaunchService } from "./launch";
import { paseoHostGateway } from "./paseo-host-gateway";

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
  // Keep at most one active daemon stream subscription per plugin instance, even when the host wraps
  // `context.paseo` in a fresh object on every RPC call; `latestPaseo` always points to the freshest handle.
  let latestPaseo: PluginHandlerContext["paseo"] | null = null;
  let subscribed = false;
  let stopSubscription: (() => void) | null = null;
  let stopped = false;

  const watchAgents = (paseo: unknown) => {
    if (stopped || !paseo || typeof paseo !== "object") return;
    if (!("agents" in paseo) || !paseo.agents || typeof paseo.agents !== "object" || !("subscribe" in paseo.agents)) return;
    const subscribe = paseo.agents.subscribe;
    if (typeof subscribe !== "function") return;
    // The host context is a validated PaseoApi; the agent stream is optional on older hosts.
    latestPaseo = paseo as PluginHandlerContext["paseo"];
    if (subscribed) return;
    const onUpdate = (update: PaseoAgentUpdate) => {
      if (stopped || !latestPaseo) return;
      const current = latestPaseo;
      const status: string | undefined = update.kind === "upsert" ? update.agent.status : undefined;
      if (
        update.kind === "upsert"
        && (status === "running" || status === "initializing" || status === "waiting")
        && !update.agent.archivedAt
      ) return;
      if (update.kind === "upsert" && !update.agent.archivedAt) {
        deferred?.notify(update.agent.id, paseoHostGateway.asDeferredHost(current));
      }
      void launches.reclaimQueued(current).catch(error => console.warn(`[project-notes] woken queue failed: ${error instanceof Error ? error.message : String(error)}`));
    };
    try {
      const off = (subscribe as (handler: (update: PaseoAgentUpdate) => void) => () => void).call(paseo.agents, onUpdate);
      subscribed = true;
      stopSubscription = typeof off === "function" ? off : null;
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
          const deferredHost = paseoHostGateway.asDeferredHost(context?.paseo);
          if (agentId) deferred?.notify(agentId, deferredHost);
          else deferred?.use(deferredHost);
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
          const deferredHost = paseoHostGateway.asDeferredHost(context?.paseo);
          if (agentId) deferred?.notify(agentId, deferredHost);
          else deferred?.use(deferredHost);
        } catch (error) {
          console.warn(`[project-notes] deferred hook wake failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      };
      try { stopHooks.push(server.addHook("agent.permission.after", wakeDeferredOnly)); } catch { /* Older hosts may not know this hook. */ }
    }
    return stopHooks;
  };
  const stop = () => {
    stopped = true;
    latestPaseo = null;
    subscribed = false;
    const off = stopSubscription;
    stopSubscription = null;
    if (off) { try { off(); } catch { /* already released */ } }
  };
  return { watchAgents, attach, stop };
}
