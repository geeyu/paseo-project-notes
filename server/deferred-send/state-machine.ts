import { MAX_PRIOR_IDS, type DeferredMessage, type DeferredStore } from "../deferred-ledger";

/** Snapshot of send-claim timestamps used to roll back a claim if the plugin stops before dispatch. */
export type DeferredSendClaimSnapshot = Pick<DeferredMessage, "sendingAt" | "firstAttemptAt" | "lastAttemptAt">;

/** Pure discriminated-union events governing every `DeferredMessage` state transition. */
export type DeferredEvent =
  | { type: "claim_send"; at: number }
  | { type: "record_attempt"; at: number }
  | { type: "mark_host_queued" }
  | { type: "advance_baseline"; baseline: string | null }
  | { type: "clear_sending"; restore?: DeferredSendClaimSnapshot }
  | { type: "hold_unknown"; note: string; at: number; clearSending?: boolean }
  | { type: "hold_failed"; note: string; at: number; clearSending?: boolean }
  | { type: "hold_stopped"; note: string; at: number }
  | { type: "hold_guard"; note: string; at: number }
  | { type: "hold_reason"; note: string; at: number }
  | { type: "retry_backoff"; at: number; maxAttempts: number; failureNote: string }
  | { type: "resume"; at: number; baseline: string | null; nextSendId?: string; immediate?: boolean };

/**
 * Pure transition reducer for a single `DeferredMessage`.
 * Never mutates its input; always returns a fresh `DeferredMessage` with canonical invariants.
 */
export function applyDeferredEvent(message: Readonly<DeferredMessage>, event: DeferredEvent): DeferredMessage {
  switch (event.type) {
    case "claim_send":
      return {
        ...message,
        sendingAt: message.sendingAt ?? event.at,
        firstAttemptAt: message.firstAttemptAt ?? event.at,
        lastAttemptAt: event.at,
      };

    case "record_attempt":
      return {
        ...message,
        firstAttemptAt: message.firstAttemptAt ?? event.at,
        lastAttemptAt: event.at,
      };

    case "mark_host_queued":
      return {
        ...message,
        hostQueued: true,
      };

    case "advance_baseline":
      return {
        ...message,
        baseline: event.baseline,
      };

    case "clear_sending":
      return event.restore
        ? {
            ...message,
            sendingAt: event.restore.sendingAt,
            firstAttemptAt: event.restore.firstAttemptAt,
            lastAttemptAt: event.restore.lastAttemptAt,
          }
        : {
            ...message,
            sendingAt: null,
          };

    case "hold_unknown":
      return {
        ...message,
        held: event.note,
        heldAt: event.at,
        outcome: "unknown",
        ...(event.clearSending ? { sendingAt: null } : {}),
      };

    case "hold_failed":
      return {
        ...message,
        held: event.note,
        heldAt: event.at,
        outcome: "failed",
        ...(event.clearSending ? { sendingAt: null } : {}),
      };

    case "hold_stopped":
      return {
        ...message,
        held: event.note,
        heldAt: event.at,
        sendingAt: null,
        outcome: null,
        firstAttemptAt: null,
        lastAttemptAt: null,
      };

    case "hold_guard":
    case "hold_reason":
      return {
        ...message,
        held: event.note,
        heldAt: event.at,
      };

    case "retry_backoff": {
      const attempts = message.attempts + 1;
      if (attempts >= event.maxAttempts) {
        return {
          ...message,
          attempts,
          held: event.failureNote,
          heldAt: event.at,
          outcome: "failed",
        };
      }
      return {
        ...message,
        attempts,
        nextAt: event.at + Math.min(60_000, 1_000 * 2 ** attempts),
      };
    }

    case "resume": {
      const rotateSendId = Boolean(event.nextSendId && event.nextSendId !== message.sendId);
      const next: DeferredMessage = {
        ...message,
        held: null,
        heldAt: null,
        attempts: 0,
        nextAt: 0,
        sendingAt: null,
        baseline: event.baseline,
        direct: false,
        outcome: null,
        ...(rotateSendId
          ? {
              sendId: event.nextSendId!,
              priorIds: [...message.priorIds, message.sendId].slice(-MAX_PRIOR_IDS),
            }
          : {}),
      };
      if (event.immediate && next.notBefore !== undefined) {
        next.notBefore = event.at;
      }
      return next;
    }
  }
}

/** Finds `messageId` in `store.messages`, applies `applyDeferredEvent` if `predicate` passes, and stores the new object. */
export function transitionStoredMessage(
  store: DeferredStore,
  messageId: string,
  event: DeferredEvent,
  predicate?: (message: DeferredMessage) => boolean,
): DeferredMessage | null {
  const index = store.messages.findIndex((entry) => entry.messageId === messageId);
  if (index === -1) return null;
  const current = store.messages[index]!;
  if (predicate && !predicate(current)) return null;
  const next = applyDeferredEvent(current, event);
  store.messages[index] = next;
  return next;
}
