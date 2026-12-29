import { basename, dirname } from "node:path";
import type { SendTarget } from "../../shared/send-plan";
import { addDefaults, t, type Params } from "../../shared/i18n";
import { kitDeferredServer } from "../../shared/locales/kit/zh-CN.json";
import {
  DAY,
  type DeferredAgentSnapshot,
  type DeferredGuard,
  type DeferredLedger,
  type DeferredMessage,
  type DeferredPaseo,
  type DeferredReceipt,
  type DeferredSendOptions,
  type DeferredStore,
  type DeferredView,
  type SendCapabilitiesLike,
} from "../deferred-ledger";
import type { AgentLockPool } from "../deferred-lock";
import { OutcomeUnknown, READ_TIMEOUT_MS, errorText, within } from "../deferred-timeline";
import { openUnifiedDb, writeStateDocument } from "../unified-db";

addDefaults({ kitDeferredServer });

export const HELD_POLL_MS = 60_000;
export const LISTED_RECEIPT_MS = 30 * 60_000;
export const MAX_MESSAGES = 100;
export const MAX_PER_AGENT = 10;
export const MAX_ATTEMPTS = 6;
export const MAX_LOCK_ERRORS = 5;
export const SEND_TIMEOUT_MS = 120_000;
export const SEND_QUEUE_WAIT_MS = 3_000;
export const RPC_BUDGET_MS = 24_000;
export const CAPABILITIES_WAIT_MS = 3_000;
export const RECENT_SAME_MS = 10_000;
export const LOOK_EVERY_MS = 60_000;
export const MAX_LOOKS = 5;
export const SETTLE_MS = SEND_TIMEOUT_MS;
export const MAX_SCHEDULE_MS = 7 * DAY;
export const SCHEDULE_SLACK_MS = 60_000;
export const MAX_TIMEOUT_MS = 2_147_483_647;

export interface DeferredRuntimeContext {
  readonly ledger: DeferredLedger;
  readonly locks: AgentLockPool;
  readonly sendingIds: Set<string>;
  readonly capabilities: (paseo?: DeferredPaseo | null) => Promise<SendCapabilitiesLike> | SendCapabilitiesLike;
  readonly pollMs: number;
  readonly answerWaitMs: number;
  readonly sendWaitMs: number;
  readonly rpcBudgetMs: number;
  readonly now: () => number;
  readonly log: (message: string, detail?: unknown) => void;
  readonly guardCheck: DeferredSendOptions["guard"] | null;
  getPaseo(): DeferredPaseo | null;
  use(paseo: DeferredPaseo | null | undefined): void;
  isStopped(): boolean;
  changeLedger<T>(update: (store: DeferredStore) => T): Promise<T>;
}

export const waiting = (message: Pick<DeferredMessage, "notBefore">, now: number) =>
  message.notBefore !== undefined && message.notBefore > now;

export const waitsFrom = (message: Pick<DeferredMessage, "createdAt" | "notBefore">) =>
  Math.max(message.createdAt, message.notBefore ?? message.createdAt);

export const note = (name: string, params?: Params) => t(`kitDeferredServer.${name}`, params);

export const NOTES = {
  get queued() { return note("queued"); },
  get scheduled() { return note("scheduled"); },
  get expiredScheduled() { return note("expiredScheduled"); },
  get sending() { return note("sending"); },
  get movedOn() { return note("movedOn"); },
  get movedOnScheduled() { return note("movedOnScheduled"); },
  get unsureScheduled() { return note("unsureScheduled"); },
  get unsure() { return note("unsure"); },
  get unknown() { return note("unknown"); },
  failed: (error: string) => note("failed", { error }),
  failedRepeatedly: (error: string) => note("failedRepeatedly", { error }),
  get stopped() { return note("stopped"); },
  get settling() { return note("settling"); },
  get unreadable() { return note("unreadable"); },
  get cannotTell() { return note("cannotTell"); },
  get strangers() { return note("strangers"); },
  get late() { return note("late"); },
  get sent() { return note("sent"); },
  get found() { return note("found"); },
  get foundSame() { return note("foundSame"); },
  get "maybe-sent"() { return note("maybeSent"); },
  get canceledUnknown() { return note("canceledUnknown"); },
  get canceledFailed() { return note("canceledFailed"); },
  get canceled() { return note("canceled"); },
  get discarded() { return note("discarded"); },
  get expired() { return note("expired"); },
  get busy() { return note("busy"); },
  get gone() { return note("gone"); },
  refused: (reason: string) => note("refused", { reason }),
  refusedAfterTry: (reason: string) => note("refusedAfterTry", { reason }),
  guardUnknown: (error: string) => note("guardUnknown", { error }),
  guardUnknownBusy: (error: string) => note("guardUnknownBusy", { error }),
  guardHeld: (error: string) => note("guardHeld", { error }),
  get lockBusy() { return note("lockBusy"); },
  get lockHeld() { return note("lockHeld"); },
};

export const expiryNote = (message: Pick<DeferredMessage, "notBefore">) =>
  message.notBefore !== undefined ? NOTES.expiredScheduled : undefined;

export const preview = (text: string) => text.replace(/\s+/g, " ").trim().slice(0, 160);

export const busy = (agent: DeferredAgentSnapshot) =>
  agent.status === "running"
  || agent.status === "initializing"
  || agent.status === "waiting"
  || !!agent.activeTurn
  || (agent.pendingPermissions?.length ?? 0) > 0;

export const failureText = (error: unknown): string => {
  if ((error as { code?: unknown } | null)?.code === "DAEMON_CONNECTION_LOST") return note("disconnected");
  const text = errorText(error);
  const start = /did not start within (\d+) seconds/.exec(text);
  if (start) return note("noStart", { seconds: start[1] });
  if (/already has an active run/i.test(text)) return note("otherRun");
  if (/foreground turn is already active/i.test(text)) return note("finishingTurn");
  if (/not found|unknown agent|no such agent/i.test(text)) return note("notFound");
  if (/timed? ?out/i.test(text)) return note("timeout");
  if (/socket|connection|disconnect|ECONNRESET|EPIPE|closed/i.test(text)) return note("disconnected");
  return text ? note("hostSaid", { text }) : note("unknownError");
};

export const requestOutcome = (error: unknown) => {
  if (error instanceof OutcomeUnknown) return true;
  if ((error as { outcome?: unknown } | null)?.outcome === "unknown") return true;
  const code = (error as { code?: unknown } | null)?.code;
  const text = `${typeof code === "string" ? code : ""} ${errorText(error)}`;
  return /agent_request_outcome_unknown|agent_request_key_conflict/.test(text);
};

const STATUSES: readonly SendTarget["status"][] = ["initializing", "idle", "running", "waiting", "error", "closed"];

export const answerFor = (view: DeferredView): "sent" | "sending" | "held" | "existing" =>
  view.state === "sent" ? "sent" : view.state === "sending" ? "sending" : view.state === "held" ? "held" : "existing";

/** Best-effort mirror of the JSON deferred-send ledger into the unified SQLite WAL database. */
export function mirrorLedgerToUnifiedDb(ledgerFile: string, store: DeferredStore): void {
  try {
    const rootDir = dirname(ledgerFile);
    const base = basename(ledgerFile);
    const namespace = base === "deferred-send.json" ? "deferred_send" : `deferred_send:${base}`;
    const db = openUnifiedDb(rootDir);
    writeStateDocument(db, namespace, store);
  } catch {
    /* Mirroring to unified SQLite WAL is best-effort and must never fail an already-committed ledger write. */
  }
}

export async function snapshotAgent(
  paseo: DeferredPaseo,
  agentId: string,
  deadline = Number.POSITIVE_INFINITY,
): Promise<DeferredAgentSnapshot | null> {
  const wait = Math.min(READ_TIMEOUT_MS, Math.max(0, deadline - Date.now()));
  const result = await within(paseo.agents.ref(agentId).refresh(), wait, () => new Error(note("readAgentTimeout")));
  return result?.agent ?? null;
}

export function toSendTarget(agent: DeferredAgentSnapshot): SendTarget {
  const raw = agent.activeTurn && agent.status === "idle" ? "running" : agent.status;
  const status = STATUSES.find((value) => value === raw) ?? "running";
  const attention = agent.attentionReason;
  return {
    provider: agent.provider ?? "",
    status,
    archivedAt: agent.archivedAt ?? null,
    requiresAttention: agent.requiresAttention === true,
    attentionReason: attention === "finished" || attention === "error" || attention === "permission" ? attention : null,
    pendingPermissions: agent.pendingPermissions?.length ?? 0,
    ...(agent.capabilities ? { capabilities: agent.capabilities } : {}),
  };
}

export async function readCapabilitiesWithTimeout(
  ctx: DeferredRuntimeContext,
  paseo?: DeferredPaseo | null,
  ms = CAPABILITIES_WAIT_MS,
): Promise<SendCapabilitiesLike> {
  try {
    return (await within(Promise.resolve(ctx.capabilities(paseo)), ms, () => new Error("reading the send capabilities timed out"))) ?? {};
  } catch (error) {
    ctx.log("could not read the daemon's send capabilities; planning cautiously", error);
    return {};
  }
}

export function messageView(ctx: DeferredRuntimeContext, message: DeferredMessage): DeferredView {
  const sending = !message.held && message.sendingAt !== null && (message.direct || ctx.sendingIds.has(message.messageId));
  return {
    messageId: message.messageId,
    agentId: message.agentId,
    key: message.key,
    source: message.source,
    preview: preview(message.text),
    createdAt: message.createdAt,
    at: message.heldAt ?? message.sendingAt ?? message.createdAt,
    state: message.held ? "held" : sending ? "sending" : "queued",
    note: message.held ?? (sending ? NOTES.sending : waiting(message, ctx.now()) ? NOTES.scheduled : NOTES.queued),
    ...(message.notBefore !== undefined ? { notBefore: message.notBefore } : {}),
  };
}

export function receiptView(receipt: DeferredReceipt): DeferredView {
  const { messageId, agentId, key, source, preview: text, createdAt, at, state, note: receiptNote } = receipt;
  return { messageId, agentId, key, source, preview: text, createdAt, at, state, note: receiptNote };
}

export async function viewMessageById(ctx: DeferredRuntimeContext, messageId: string): Promise<DeferredView | null> {
  const store = await ctx.ledger.read();
  const message = store.messages.find((entry) => entry.messageId === messageId);
  if (message) return messageView(ctx, message);
  for (let index = store.receipts.length - 1; index >= 0; index--) {
    const receipt = store.receipts[index];
    if (receipt && receipt.messageId === messageId) return receiptView(receipt);
  }
  return null;
}

export function sameContent(ctx: DeferredRuntimeContext, store: DeferredStore, agentId: string, key: string): DeferredView | null {
  const queued = store.messages.find((entry) => entry.agentId === agentId && entry.key === key);
  if (queued) return messageView(ctx, queued);
  const since = ctx.now() - RECENT_SAME_MS;
  for (let index = store.receipts.length - 1; index >= 0; index--) {
    const receipt = store.receipts[index];
    if (receipt && receipt.at >= since && receipt.agentId === agentId && receipt.key === key && (receipt.state === "sent" || receipt.state === "maybe-sent")) {
      return receiptView(receipt);
    }
  }
  return null;
}

export function sameGroup(ctx: DeferredRuntimeContext, store: DeferredStore, agentId: string, group: string | null): DeferredView | null {
  if (!group) return null;
  const queued = store.messages.find((entry) => entry.agentId === agentId && entry.group === group);
  if (queued) return messageView(ctx, queued);
  for (let index = store.receipts.length - 1; index >= 0; index--) {
    const receipt = store.receipts[index];
    if (receipt && receipt.agentId === agentId && receipt.group === group && (receipt.state === "sent" || receipt.state === "maybe-sent")) {
      return receiptView(receipt);
    }
  }
  return null;
}

export function checkRoom(store: DeferredStore, agentId: string): void {
  if (store.messages.length >= MAX_MESSAGES) throw new Error(note("tooManyQueued"));
  if (store.messages.filter((entry) => entry.agentId === agentId).length >= MAX_PER_AGENT) throw new Error(note("tooManyForAgent"));
}

export function settleMessage(
  ctx: DeferredRuntimeContext,
  store: DeferredStore,
  message: DeferredMessage,
  state: DeferredReceipt["state"],
  text?: string,
): void {
  store.messages = store.messages.filter((entry) => entry !== message);
  store.receipts.push({
    messageId: message.messageId,
    agentId: message.agentId,
    key: message.key,
    group: message.group,
    source: message.source,
    preview: preview(message.text),
    createdAt: message.createdAt,
    state,
    at: ctx.now(),
    note: text ?? NOTES[state],
  });
}

export function settleAgentMessages(
  ctx: DeferredRuntimeContext,
  agentId: string,
  state: DeferredReceipt["state"],
): Promise<void> {
  return ctx.changeLedger((store) => {
    for (const message of store.messages.filter((entry) => entry.agentId === agentId && !ctx.sendingIds.has(entry.messageId))) {
      settleMessage(ctx, store, message, state);
    }
  });
}

export async function checkGuardCondition(
  ctx: DeferredRuntimeContext,
  agentId: string,
  guard: DeferredGuard,
  agent: DeferredAgentSnapshot,
  deadline = Number.POSITIVE_INFINITY,
): Promise<string | null> {
  const check = ctx.guardCheck;
  if (!check) throw new Error(note("noGuardCheck"));
  const wait = Math.min(READ_TIMEOUT_MS, Math.max(0, deadline - Date.now()));
  const reason = await within(Promise.resolve().then(() => check({ agentId, guard, agent })), wait, () => new Error(note("checkTimeout")));
  return reason?.trim() || null;
}

export async function evaluateDeliveryGuard(
  ctx: DeferredRuntimeContext,
  agentId: string,
  head: DeferredMessage,
  agent: DeferredAgentSnapshot,
): Promise<boolean> {
  let verdict: { reason: string } | { unknown: string } | null = null;
  try {
    const reason = await checkGuardCondition(ctx, agentId, head.guard ?? {}, agent);
    if (reason) verdict = { reason };
  } catch (error) {
    verdict = { unknown: errorText(error) };
  }
  if (!verdict) return true;
  const found = verdict;
  await ctx.changeLedger((store) => {
    const message = store.messages.find((entry) => entry.messageId === head.messageId);
    if (!message || message.held || message.direct || ctx.sendingIds.has(message.messageId)) return;
    if ("unknown" in found) Object.assign(message, { held: NOTES.guardHeld(found.unknown), heldAt: ctx.now() });
    else if (message.lastAttemptAt !== null) settleMessage(ctx, store, message, "maybe-sent", NOTES.refusedAfterTry(found.reason));
    else settleMessage(ctx, store, message, "discarded", NOTES.refused(found.reason));
  });
  return false;
}

export class ClaimRegistry {
  private readonly claims = new Map<string, { messageId: string; done: Promise<unknown> }>();

  async claim<T>(
    agentId: string,
    claim: readonly string[],
    messageId: string,
    deadline: number,
    work: () => Promise<T>,
  ): Promise<{ claimed: true; value: T } | { claimed: false; messageId: string } | "late"> {
    const name = JSON.stringify([agentId, ...claim]);
    const current = this.claims.get(name);
    if (current) {
      const waited = await within(current.done.then(() => true, () => true), Math.max(0, deadline - Date.now()), () => new Error("late")).catch(() => false);
      return waited ? { claimed: false, messageId: current.messageId } : "late";
    }
    const done = work();
    this.claims.set(name, { messageId, done });
    try {
      return { claimed: true, value: await done };
    } finally {
      if (this.claims.get(name)?.done === done) this.claims.delete(name);
    }
  }
}
