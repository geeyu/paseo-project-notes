import type { DeferredAgentQueueHandle, DeferredAgentSnapshot, DeferredMessage, DeferredPaseo } from "./deferred-ledger";
import { OutcomeUnknown, READ_TIMEOUT_MS, within } from "./deferred-timeline";

/** Returns the Paseo 0.22 native `AgentQueue` handle when exposed by the connected host, else `null`. */
export function nativeQueueOf(paseo: DeferredPaseo | null | undefined, agentId: string): DeferredAgentQueueHandle | null {
  if (!paseo) return null;
  const ref = paseo.agents.ref(agentId);
  const queue = ref?.queue;
  if (!queue || typeof queue.list !== "function" || typeof queue.withdraw !== "function") return null;
  return queue;
}

/**
 * Whether a queued message can be handed straight to Paseo 0.22's daemon-native `AgentQueue`
 * (`activeTurnBehavior: "queue"`): plain follow-ups with no plugin-side `guard`, no future `notBefore` schedule,
 * no held confirmation reason, and no pending approval requests that require plugin-side holding.
 */
export function canDelegateToHostQueue(
  message: Pick<DeferredMessage, "guard" | "notBefore" | "held" | "direct">,
  agent: DeferredAgentSnapshot,
  now: number,
): boolean {
  if (message.direct || message.held || message.guard) return false;
  if (message.notBefore !== undefined && message.notBefore > now) return false;
  if ((agent.pendingPermissions?.length ?? 0) > 0) return false;
  return true;
}

export type HostEnqueueResult =
  | { status: "queued" }
  | { status: "dispatched" };

/**
 * Hands a message to Paseo 0.22's native daemon queue (`activeTurnBehavior: "queue"`), then checks `queue.list()`
 * to see whether the daemon kept it queued (active turn running) or dispatched it immediately (agent idle).
 */
export async function enqueueToHostQueue(
  paseo: DeferredPaseo,
  agentId: string,
  text: string,
  messageId: string,
  sendTimeoutMs: number,
): Promise<HostEnqueueResult> {
  const ref = paseo.agents.ref(agentId);
  await within(
    ref.send(text, { activeTurnBehavior: "queue", messageId }),
    sendTimeoutMs,
    () => new OutcomeUnknown("send did not answer in time"),
  );
  const state = await listHostQueue(paseo, agentId);
  if (!state) return { status: "queued" };
  return state.ids.has(messageId) ? { status: "queued" } : { status: "dispatched" };
}

/** Reads the daemon's current native queue item ids for `agentId`, or `null` if unavailable/errored. */
export async function listHostQueue(
  paseo: DeferredPaseo,
  agentId: string,
  deadline = Number.POSITIVE_INFINITY,
): Promise<{ held: boolean; ids: Set<string> } | null> {
  const queue = nativeQueueOf(paseo, agentId);
  if (!queue) return null;
  const wait = Math.min(READ_TIMEOUT_MS, Math.max(0, deadline - Date.now()));
  if (wait <= 0) return null;
  try {
    const state = await within(queue.list(), wait, () => new Error("reading agent queue timed out"));
    const items = Array.isArray(state?.items) ? state.items : [];
    return {
      held: state?.held === true,
      ids: new Set(items.map((item) => item.id).filter((id): id is string => typeof id === "string")),
    };
  } catch {
    return null;
  }
}

export async function withdrawFromHostQueue(
  paseo: DeferredPaseo,
  agentId: string,
  messageId: string,
): Promise<"withdrawn" | "already_dispatching" | "not_found" | "unavailable"> {
  const queue = nativeQueueOf(paseo, agentId);
  if (!queue) return "unavailable";
  const result = await within(queue.withdraw(messageId), READ_TIMEOUT_MS, () => new Error("withdrawing queued message timed out"));
  if (result.withdrawn) return "withdrawn";
  return result.reason;
}

export async function promoteInHostQueue(
  paseo: DeferredPaseo,
  agentId: string,
  messageId: string,
  behavior: "steer" | "interrupt",
): Promise<"promoted" | "already_dispatching" | "not_found" | "unavailable"> {
  const queue = nativeQueueOf(paseo, agentId);
  if (!queue?.promote) return "unavailable";
  const result = await within(queue.promote(messageId, behavior), READ_TIMEOUT_MS, () => new Error("promoting queued message timed out"));
  if (result.promoted) return "promoted";
  return result.reason;
}

/** Subscribes to live Paseo 0.22 native `AgentQueue` updates when supported; returns cleanup or `null`. */
export function subscribeHostQueue(
  paseo: DeferredPaseo,
  agentId: string,
  onUpdate: (state: { held: boolean; ids: Set<string> }) => void,
  onError?: (error: unknown) => void,
): (() => void) | null {
  const queue = nativeQueueOf(paseo, agentId);
  if (!queue?.subscribe) return null;
  try {
    return queue.subscribe(
      (state) => {
        const items = Array.isArray(state?.items) ? state.items : [];
        onUpdate({
          held: state?.held === true,
          ids: new Set(items.map((item) => item.id).filter((id): id is string => typeof id === "string")),
        });
      },
      onError ? { onError } : undefined,
    );
  } catch {
    return null;
  }
}
