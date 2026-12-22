import type { DeferredMessage, DeferredPaseo } from "./deferred-ledger";

export const READ_TIMEOUT_MS = 15_000;
/** Timeline pages (100 entries each) searched back from the end. */
export const TIMELINE_PAGES = 4;
/** Timeline pages searched for an earlier send when the user says to send it anyway. */
export const RESUME_PAGES = 10;
/** Entries this much older than a message's first send cannot be it (Paseo records it when a turn takes it). */
const ATTEMPT_MARGIN_MS = 60_000;

export class OutcomeUnknown extends Error {}

export function errorText(error: unknown): string {
  // An error from another realm (the plugin sandbox, the RPC bridge) is not `instanceof Error` here.
  const message = (error as { message?: unknown } | null)?.message;
  return (typeof message === "string" ? message : String(error ?? "")).slice(0, 200);
}

/** `work`, or `timeout()` after `ms`. The timer is cleared as soon as `work` settles. */
export function within<T>(work: Promise<T>, ms: number, timeout: () => Error): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(timeout()), ms);
  });
  return Promise.race([work, limit]).finally(() => clearTimeout(timer));
}

/** Wait for `work` at most `ms`; it keeps running afterwards. */
export async function briefly(work: Promise<unknown>, ms: number): Promise<void> {
  await within(work, ms, () => new Error("still running")).catch(() => undefined);
}

/**
 * The agent's projected timeline from the end backwards, up to `pages` pages of 100 when a long turn hides what
 * `visit` looks for: the first value `visit` returns for an entry (`undefined` goes on; `at` is the entry's time, or
 * null), else where the walk ended: at the start of the timeline, or at the page limit. Throws when the timeline
 * cannot be read.
 */
export async function walkTimeline<T>(
  paseo: DeferredPaseo,
  agentId: string,
  pages: number,
  visit: (item: { type?: unknown; clientMessageId?: unknown; text?: unknown }, at: number | null) => T | undefined,
  deadline = Number.POSITIVE_INFINITY,
  timeoutMessage = "timeline read timed out",
): Promise<{ found: T } | { end: "start" | "limit" | "slow" }> {
  let cursor: { epoch: string; seq: number } | null = null;
  for (let page = 0; page < pages; page++) {
    const left = deadline - Date.now();
    if (left <= 0) return { end: "slow" };
    const options = cursor === null
      ? { direction: "tail" as const, limit: 100, projection: "projected" as const }
      : { direction: "before" as const, cursor, limit: 100, projection: "projected" as const };
    const result = (await within(paseo.agents.ref(agentId).timeline.refetch(options), Math.min(READ_TIMEOUT_MS, left), () => new Error(timeoutMessage))) as
      { entries?: unknown; rows?: unknown; startCursor?: { epoch: string; seq: number } | null; hasOlder?: unknown } | null;
    const rows = result?.entries ?? result?.rows;
    if (!Array.isArray(rows)) return { end: "limit" };
    for (let index = rows.length - 1; index >= 0; index--) {
      const entry = rows[index] as { item?: { type?: unknown; clientMessageId?: unknown; text?: unknown }; timestamp?: unknown } | null;
      if (!entry?.item) continue;
      const time = typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) : Number.NaN;
      const value = visit(entry.item, Number.isFinite(time) ? time : null);
      if (value !== undefined) return { found: value };
    }
    if (result?.hasOlder !== true) return { end: "start" };
    if (!result.startCursor) return { end: "limit" };
    cursor = result.startCursor;
  }
  return { end: "limit" };
}

/**
 * Did a send of this message reach the agent? Paseo records it in the timeline, our id as its `clientMessageId`,
 * when a turn takes it. A user message without a client id but with this text counts as found too (a timeline
 * rebuilt from the provider's history loses the ids). "absent" only once the timeline back to before the first send
 * has been read without it and without any user message of unknown origin; otherwise "strangers", "long" (further
 * back than `pages`) or "slow" (past `deadline`). Throws when the timeline cannot be read.
 */
export async function arrivedInTimeline(
  paseo: DeferredPaseo,
  message: Pick<DeferredMessage, "agentId" | "sendId" | "priorIds" | "firstAttemptAt" | "createdAt" | "text">,
  pages: number,
  deadline = Number.POSITIVE_INFINITY,
  timeoutMessage = "timeline read timed out",
): Promise<"found" | "same" | "absent" | "strangers" | "long" | "slow"> {
  const ids = new Set([message.sendId, ...message.priorIds]);
  const first = message.firstAttemptAt ?? message.createdAt;
  const since = first - ATTEMPT_MARGIN_MS;
  const text = message.text.trim();
  let strangers = false;
  let same = false;
  const walk = await walkTimeline(paseo, message.agentId, pages, (item, at) => {
    if (at !== null && at < since) return "past" as const;
    if (item.type !== "user_message") return undefined;
    if (typeof item.clientMessageId === "string" && item.clientMessageId) return ids.has(item.clientMessageId) ? ("found" as const) : undefined;
    // No client id (another surface, or a timeline rebuilt from the provider's history). The same words count only
    // when they came after the first send: earlier ones are an earlier message, not this one.
    if (typeof item.text === "string" && item.text.trim() === text && at !== null && at >= first) same = true;
    else strangers = true;
    return undefined;
  }, deadline, timeoutMessage);
  if ("found" in walk && walk.found === "found") return "found";
  if (same) return "same";
  if (strangers) return "strangers";
  if ("found" in walk || walk.end === "start") return "absent";
  return walk.end === "slow" ? "slow" : "long";
}

/**
 * Is the agent's latest user message one the queues sent (Paseo records our `messageId` as its `clientMessageId`)?
 * `null` when it is not found or carries no id. Throws when the timeline cannot be read.
 */
export async function latestUserMessageIsOwn(
  paseo: DeferredPaseo,
  agentId: string,
  ids: ReadonlySet<string>,
  timeoutMessage = "timeline read timed out",
): Promise<boolean | null> {
  const walk = await walkTimeline(paseo, agentId, TIMELINE_PAGES, (item) => {
    if (item.type !== "user_message") return undefined;
    return typeof item.clientMessageId === "string" ? ids.has(item.clientMessageId) : null;
  }, Number.POSITIVE_INFINITY, timeoutMessage);
  return "found" in walk ? walk.found : null;
}
