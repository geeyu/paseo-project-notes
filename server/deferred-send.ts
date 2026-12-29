import { randomUUID } from "node:crypto";
import { basename, dirname, join } from "node:path";
import PQueue from "p-queue";
import { canSteer, consentFor, coversConsent, permissionIds, sendPlan, type SendTarget } from "../shared/send-plan";
import { openUnifiedDb, writeStateDocument } from "./unified-db";
import { addDefaults, t, type Params } from "../shared/i18n";
import { kitDeferredServer } from "../shared/locales/kit/zh-CN.json";
import {
  DAY,
  DeferredLedger,
  MAX_DEFERRED_TEXT,
  MAX_PRIOR_IDS,
  RECEIPT_MS,
  groupOf,
  guardOf,
  keyOf,
  type DeferredAgentSnapshot,
  type DeferredGuard,
  type DeferredMessage,
  type DeferredPaseo,
  type DeferredReceipt,
  type DeferredSendInput,
  type DeferredSendOptions,
  type DeferredSendResult,
  type DeferredState,
  type DeferredStore,
  type DeferredView,
  type SendCapabilitiesLike,
} from "./deferred-ledger";
import { AgentLockPool } from "./deferred-lock";
import {
  OutcomeUnknown,
  READ_TIMEOUT_MS,
  RESUME_PAGES,
  TIMELINE_PAGES,
  arrivedInTimeline,
  briefly,
  errorText,
  latestUserMessageIsOwn,
  within,
} from "./deferred-timeline";
import {
  canDelegateToHostQueue,
  enqueueToHostQueue,
  listHostQueue,
  nativeQueueOf,
  promoteInHostQueue,
  subscribeHostQueue,
  withdrawFromHostQueue,
} from "./deferred-host-queue";

addDefaults({ kitDeferredServer });

export { MAX_DEFERRED_TEXT };
export type {
  DeferredAgentSnapshot,
  DeferredGuard,
  DeferredPaseo,
  DeferredSendInput,
  DeferredSendOptions,
  DeferredSendResult,
  DeferredState,
  DeferredView,
  SendCapabilitiesLike,
};

/**
 * Plugin server ledger for sending messages to existing agents (「等这一轮结束再发」 & direct send):
 * - On Paseo 0.22+, plain turn-end queued follow-ups (no `guard`, no future `notBefore`, no pending approvals)
 *   delegate directly to Paseo's daemon-native `AgentQueue` (`send(..., { activeTurnBehavior: "queue" })`,
 *   `queue.withdraw`, `queue.promote`, `queue.list`, `queue.subscribe`), eliminating idle-window races and polling.
 * - Direct sends (`send()`), approval-gated sends, guarded quick replies, scheduled (`notBefore`) messages, and hosts
 *   without `AgentQueue` keep full consent binding, cross-plugin SQLite locking, deduplication, and timeline recovery.
 */

const HELD_POLL_MS = 60_000;
const LISTED_RECEIPT_MS = 30 * 60_000;
const MAX_MESSAGES = 100;
const MAX_PER_AGENT = 10;
const MAX_ATTEMPTS = 6;
const MAX_LOCK_ERRORS = 5;
const SEND_TIMEOUT_MS = 120_000;
const SEND_QUEUE_WAIT_MS = 3_000;
const RPC_BUDGET_MS = 24_000;
const CAPABILITIES_WAIT_MS = 3_000;
const RECENT_SAME_MS = 10_000;
const LOOK_EVERY_MS = 60_000;
const MAX_LOOKS = 5;
const SETTLE_MS = SEND_TIMEOUT_MS;
export const MAX_SCHEDULE_MS = 7 * DAY;
const SCHEDULE_SLACK_MS = 60_000;
const MAX_TIMEOUT_MS = 2_147_483_647;

/** One-shot timer that segments delays beyond Node's 32-bit `setTimeout` limit, with `unref()` and `cancel()`. */
function scheduleAt(atMs: number, cb: () => void): { cancel: () => void } {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let canceled = false;
  const arm = (delay: number) => {
    timer = setTimeout(() => {
      timer = null;
      if (canceled) return;
      const remaining = atMs - Date.now();
      if (remaining > 0) { arm(Math.min(remaining, MAX_TIMEOUT_MS)); return; }
      cb();
    }, delay);
    (timer as { unref?: () => void }).unref?.();
  };
  arm(Math.min(Math.max(0, atMs - Date.now()), MAX_TIMEOUT_MS));
  return { cancel() { canceled = true; if (timer) { clearTimeout(timer); timer = null; } } };
}

const waiting = (message: Pick<DeferredMessage, "notBefore">, now: number) => message.notBefore !== undefined && message.notBefore > now;
const waitsFrom = (message: Pick<DeferredMessage, "createdAt" | "notBefore">) => Math.max(message.createdAt, message.notBefore ?? message.createdAt);

const note = (name: string, params?: Params) => t(`kitDeferredServer.${name}`, params);
const NOTES = {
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

const expiryNote = (message: Pick<DeferredMessage, "notBefore">) => message.notBefore !== undefined ? NOTES.expiredScheduled : undefined;
const preview = (text: string) => text.replace(/\s+/g, " ").trim().slice(0, 160);
const busy = (agent: DeferredAgentSnapshot) =>
  agent.status === "running" || agent.status === "initializing" || agent.status === "waiting" || !!agent.activeTurn || (agent.pendingPermissions?.length ?? 0) > 0;

const failureText = (error: unknown): string => {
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

const requestOutcome = (error: unknown) => {
  if (error instanceof OutcomeUnknown) return true;
  if ((error as { outcome?: unknown } | null)?.outcome === "unknown") return true;
  const code = (error as { code?: unknown } | null)?.code;
  const text = `${typeof code === "string" ? code : ""} ${errorText(error)}`;
  return /agent_request_outcome_unknown|agent_request_key_conflict/.test(text);
};

const STATUSES: readonly SendTarget["status"][] = ["initializing", "idle", "running", "waiting", "error", "closed"];
const answerFor = (view: DeferredView): "sent" | "sending" | "held" | "existing" =>
  view.state === "sent" ? "sent" : view.state === "sending" ? "sending" : view.state === "held" ? "held" : "existing";

export class DeferredSend {
  private readonly ledger: DeferredLedger;
  private readonly locks: AgentLockPool;
  private readonly capabilities: (paseo?: DeferredPaseo | null) => Promise<SendCapabilitiesLike> | SendCapabilitiesLike;
  private readonly pollMs: number;
  private readonly answerWaitMs: number;
  private readonly sendWaitMs: number;
  private readonly rpcBudgetMs: number;
  private readonly now: () => number;
  private readonly log: (message: string, detail?: unknown) => void;
  private readonly guardCheck: DeferredSendOptions["guard"] | null;

  private paseo: DeferredPaseo | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private readonly notifyTimers = new Set<ReturnType<typeof setTimeout>>();
  /** Exact one-shot segmented wake timer for the earliest pending `notBefore` schedule. */
  private scheduledJob: { at: number; cancel: () => void } | null = null;
  private readonly agentQueues = new Map<string, PQueue>();
  private readonly sendingIds = new Set<string>();
  private readonly lockErrors = new Map<string, number>();
  private readonly lookedAt = new Map<string, number>();
  private readonly claims = new Map<string, { messageId: string; done: Promise<unknown> }>();
  /** Live Paseo 0.22 native `AgentQueue` subscriptions keyed by agentId. */
  private readonly hostQueueSubs = new Map<string, () => void>();
  private readonly lookQueue = new PQueue({ concurrency: 1 });
  private readonly ledgerFile: string;
  private stopped = false;

  constructor(options: DeferredSendOptions) {
    this.capabilities = options.capabilities ?? (() => ({}));
    this.pollMs = options.pollMs ?? 5_000;
    this.answerWaitMs = options.answerWaitMs ?? 5_000;
    this.sendWaitMs = options.sendWaitMs ?? 20_000;
    this.rpcBudgetMs = options.rpcBudgetMs ?? RPC_BUDGET_MS;
    this.now = options.now ?? Date.now;
    this.log = options.log ?? ((message, detail) => console.warn(`deferred-send: ${message}`, detail ?? ""));
    this.guardCheck = options.guard ?? null;
    this.ledgerFile = options.file;
    this.ledger = new DeferredLedger(options.file, this.now, this.log, () => note("tooManyQueued"));
    const lockDir = options.lockDirectory ?? join(dirname(dirname(options.file)), ".deferred-send-locks");
    this.locks = new AgentLockPool(lockDir, RECEIPT_MS, this.now, this.log, () => note("lockUnusable"));
  }

  private mirrorLedgerToUnifiedDb(store: DeferredStore): void {
    if (this.stopped) return;
    try {
      const rootDir = dirname(this.ledgerFile);
      const base = basename(this.ledgerFile);
      const namespace = base === "deferred-send.json" ? "deferred_send" : `deferred_send:${base}`;
      const db = openUnifiedDb(rootDir);
      writeStateDocument(db, namespace, store);
    } catch {
      /* Mirroring to unified SQLite WAL is best-effort and must never fail an already-committed ledger write. */
    }
  }

  private async changeLedger<T>(update: (store: DeferredStore) => T): Promise<T> {
    let snapshot: DeferredStore | null = null;
    const result = await this.ledger.change((store) => {
      const value = update(store);
      snapshot = store;
      return value;
    });
    if (snapshot) this.mirrorLedgerToUnifiedDb(snapshot);
    return result;
  }

  /** Remember an API handle from any RPC or hook context: after a reload the queue has none until one arrives. */
  use(paseo: DeferredPaseo | null | undefined): void {
    if (!paseo || this.stopped) return;
    const first = !this.paseo;
    this.paseo = paseo;
    if (first) this.schedule(0);
  }

  /** From an existing turn-ended or permission-resolved hook: look at this agent shortly, before the next poll. */
  notify(agentId: string, paseo?: DeferredPaseo | null): void {
    this.use(paseo);
    if (this.stopped || this.ledger.hasMessages === false) return;
    const timer = setTimeout(() => {
      this.notifyTimers.delete(timer);
      if (this.stopped) return;
      void this.flush(agentId).catch((error) => this.log("delivery failed", error));
    }, 400);
    this.notifyTimers.add(timer);
    (timer as { unref?: () => void }).unref?.();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    for (const timer of this.notifyTimers) clearTimeout(timer);
    this.notifyTimers.clear();
    this.clearScheduledJob();
    for (const off of this.hostQueueSubs.values()) {
      try { off(); } catch { /* already unsubscribed */ }
    }
    this.hostQueueSubs.clear();
    this.locks.stop();
    await Promise.allSettled([
      ...[...this.agentQueues.values()].map((queue) => queue.onIdle()),
      this.lookQueue.onIdle(),
    ]);
  }

  async send(input: DeferredSendInput, paseo?: DeferredPaseo | null): Promise<DeferredSendResult> {
    this.use(paseo);
    const api = paseo ?? this.paseo;
    if (!api) throw new Error(note("notConnected"));
    if (!input.text.trim()) throw new Error(note("empty"));
    if (input.text.length > MAX_DEFERRED_TEXT) throw new Error(note("tooLong"));
    const key = keyOf(input.messageId, input.text, input.key), group = groupOf(input.group);
    const deadline = Date.now() + this.rpcBudgetMs;
    for (;;) {
      const known = await this.view(input.messageId);
      if (known) return { status: answerFor(known), view: known };
      const store = await this.ledger.read();
      const other = this.sameContent(store, input.agentId, key) ?? this.sameGroup(store, input.agentId, group);
      if (other) return { status: "existing", view: other };
      const claim = await this.claimKey(input.agentId, group ? ["group", group] : [key], input.messageId, deadline, () => this.sendClaimed(api, input, key, deadline));
      if (claim === "late") return { status: "busy", message: NOTES.busy };
      if (claim.claimed) return claim.value;
      const first = await this.view(claim.messageId);
      if (first) return { status: first.messageId === input.messageId ? answerFor(first) : "existing", view: first };
    }
  }

  private async claimKey<T>(agentId: string, claim: readonly string[], messageId: string, deadline: number, work: () => Promise<T>): Promise<{ claimed: true; value: T } | { claimed: false; messageId: string } | "late"> {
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

  private async sendClaimed(api: DeferredPaseo, input: DeferredSendInput, key: string, deadline: number): Promise<DeferredSendResult> {
    const answerBy = Math.min(deadline, deadline - this.rpcBudgetMs + this.sendWaitMs);
    let commit: (view: DeferredView) => void = () => undefined;
    const committed = new Promise<DeferredView>((resolve) => { commit = resolve; });
    const outcome = this.exclusive(input.agentId, () => this.sendNow(api, input, key, commit, deadline));
    const first = await Promise.race([outcome, committed.then((view) => ({ status: "sending" as const, view }))]);
    if (first === "busy") return { status: "busy", message: NOTES.busy };
    if (first.status !== "sending") return first;
    const settled = await within(outcome, Math.max(0, answerBy - Date.now()), () => new Error("still sending")).catch(() => null);
    if (settled && settled !== "busy") return settled;
    const view = await within(this.view(input.messageId), Math.max(0, deadline - Date.now()), () => new Error("late")).catch(() => null);
    return view ? { status: answerFor(view), view } : first;
  }

  async enqueue(input: Pick<DeferredSendInput, "agentId" | "text" | "messageId" | "source" | "key" | "group" | "guard" | "notBefore">, paseo?: DeferredPaseo | null): Promise<DeferredView> {
    this.use(paseo);
    const api = paseo ?? this.paseo;
    if (!api) throw new Error(note("notConnected"));
    if (!input.text.trim()) throw new Error(note("empty"));
    if (input.text.length > MAX_DEFERRED_TEXT) throw new Error(note("tooLongToQueue"));
    if (input.notBefore !== undefined && input.notBefore !== null) {
      if (!Number.isFinite(input.notBefore)) throw new Error(note("badSchedule"));
      if (input.notBefore > this.now() + MAX_SCHEDULE_MS + SCHEDULE_SLACK_MS) throw new Error(note("tooFarAhead"));
    }
    const key = keyOf(input.messageId, input.text, input.key), group = groupOf(input.group);
    const deadline = Date.now() + this.rpcBudgetMs;
    for (;;) {
      const known = await this.view(input.messageId);
      if (known) return known;
      const claim = await this.claimKey(input.agentId, group ? ["group", group] : [key], input.messageId, deadline, () => this.enqueueClaimed(api, input, key, group, deadline));
      if (claim === "late") throw new Error(NOTES.busy);
      if (claim.claimed) return claim.value;
      const first = await this.view(claim.messageId);
      if (first) return first;
    }
  }

  private async enqueueClaimed(api: DeferredPaseo, input: Pick<DeferredSendInput, "agentId" | "text" | "messageId" | "source" | "guard" | "notBefore">, key: string, group: string | null, deadline: number): Promise<DeferredView> {
    const agent = await this.snapshot(api, input.agentId, deadline);
    if (!agent || agent.archivedAt) throw new Error(note("goneCannotQueue"));
    const guard = guardOf(input.guard);
    let verdict: { reason: string } | { unknown: string } | null = null;
    if (guard) {
      try {
        const reason = await this.checkGuard(input.agentId, guard, agent, deadline);
        if (reason) verdict = { reason };
      } catch (error) {
        verdict = { unknown: errorText(error) };
      }
    }
    const unknown = verdict && "unknown" in verdict ? NOTES.guardHeld(verdict.unknown) : null;
    const queued = await this.changeLedger((store): DeferredMessage | DeferredView => {
      const again = store.messages.find((entry) => entry.messageId === input.messageId);
      if (again) return again;
      const existing = this.sameContent(store, input.agentId, key) ?? this.sameGroup(store, input.agentId, group);
      if (existing) return existing;
      if (verdict && "reason" in verdict) {
        const receipt: DeferredReceipt = {
          messageId: input.messageId, agentId: input.agentId, key, group, source: (input.source ?? "").slice(0, 200), preview: preview(input.text),
          createdAt: this.now(), state: "discarded", at: this.now(), note: NOTES.refused(verdict.reason),
        };
        store.receipts.push(receipt);
        return this.receiptView(receipt);
      }
      this.checkRoom(store, input.agentId);
      const message: DeferredMessage = {
        messageId: input.messageId, agentId: input.agentId, key, source: (input.source ?? "").slice(0, 200), text: input.text,
        createdAt: this.now(), baseline: agent.lastUserMessageAt ?? null, held: unknown, heldAt: unknown ? this.now() : null, attempts: 0, nextAt: 0, sendingAt: null,
        direct: false, behavior: "steer", outcome: null, sendId: input.messageId, priorIds: [], firstAttemptAt: null, lastAttemptAt: null, group, guard,
        ...(typeof input.notBefore === "number" && input.notBefore > this.now() ? { notBefore: input.notBefore } : {}),
      };
      store.messages.push(message);
      return message;
    });
    if (!("text" in queued)) return queued;

    // Paseo 0.22 native AgentQueue fast path: hand plain follow-ups straight to the daemon's queue.
    if (nativeQueueOf(api, queued.agentId) && canDelegateToHostQueue(queued, agent, this.now())) {
      await briefly(this.delegateToHostQueue(api, queued), Math.min(this.answerWaitMs, Math.max(0, deadline - Date.now())));
      const current = await this.view(input.messageId);
      if (current?.state === "queued") this.schedule(this.hostQueueSubs.has(queued.agentId) ? HELD_POLL_MS : this.pollMs);
      return current ?? this.messageView(queued);
    }

    const scheduled = waiting(queued, this.now());
    if (!busy(agent) && !scheduled) await briefly(this.deliver(queued.agentId), Math.min(this.answerWaitMs, Math.max(0, deadline - Date.now())));
    if (scheduled) this.scheduleAt(queued.notBefore!);
    else this.schedule(this.pollMs);
    return (await this.view(input.messageId)) ?? this.messageView(queued);
  }

  /** Hands a queued ledger item to Paseo 0.22's native `AgentQueue` (`activeTurnBehavior: "queue"`). */
  private async delegateToHostQueue(api: DeferredPaseo, message: DeferredMessage): Promise<void> {
    if (this.stopped || this.sendingIds.has(message.messageId)) return;
    const at = this.now();
    this.sendingIds.add(message.messageId);
    try {
      await this.changeLedger((store) => {
        const entry = store.messages.find((candidate) => candidate.messageId === message.messageId);
        if (!entry || entry.held || entry.hostQueued) return;
        entry.firstAttemptAt ??= at;
        entry.lastAttemptAt = at;
        if (!store.sends.some((send) => send.messageId === entry.sendId)) store.sends.push({ agentId: entry.agentId, messageId: entry.sendId, recordedAt: at });
      });
      const result = await enqueueToHostQueue(api, message.agentId, message.text, message.sendId, SEND_TIMEOUT_MS);
      this.sendingIds.delete(message.messageId);
      if (result.status === "dispatched") {
        await this.changeLedger((store) => {
          const entry = store.messages.find((candidate) => candidate.messageId === message.messageId);
          if (entry) this.settle(store, entry, "sent");
        });
      } else {
        await this.changeLedger((store) => {
          const entry = store.messages.find((candidate) => candidate.messageId === message.messageId);
          if (entry && !entry.held) entry.hostQueued = true;
        });
        this.ensureHostQueueSubscription(api, message.agentId);
      }
    } catch (error) {
      this.sendingIds.delete(message.messageId);
      if (requestOutcome(error)) {
        this.log("native queue handoff outcome unknown; held for the user", { agentId: message.agentId, messageId: message.messageId });
        await this.changeLedger((store) => {
          const entry = store.messages.find((candidate) => candidate.messageId === message.messageId);
          if (entry) Object.assign(entry, { held: NOTES.unknown, heldAt: this.now(), outcome: "unknown" });
        });
      } else {
        // Gracefully keep in plugin ledger so fallback delivery handles older daemons or transient failures.
        this.log("native queue handoff fell back to plugin queue", { agentId: message.agentId, messageId: message.messageId, error: errorText(error) });
      }
    } finally {
      this.sendingIds.delete(message.messageId);
    }
  }

  private ensureHostQueueSubscription(api: DeferredPaseo, agentId: string): void {
    if (this.stopped || this.hostQueueSubs.has(agentId)) return;
    const off = subscribeHostQueue(
      api,
      agentId,
      (state) => { void this.reconcileHostQueueState(api, agentId, state.ids).catch((error) => this.log("queue reconcile failed", error)); },
      (error) => this.log("native queue subscription error", error),
    );
    if (off) this.hostQueueSubs.set(agentId, off);
  }

  private dropHostQueueSubscription(agentId: string): void {
    const off = this.hostQueueSubs.get(agentId);
    if (!off) return;
    this.hostQueueSubs.delete(agentId);
    try { off(); } catch { /* already unsubscribed */ }
  }

  private async reconcileHostQueues(api: DeferredPaseo, agentId?: string): Promise<void> {
    const store = await this.ledger.read();
    const agents = new Set(
      store.messages
        .filter((entry) => entry.hostQueued && (!agentId || entry.agentId === agentId))
        .map((entry) => entry.agentId),
    );
    for (const id of agents) {
      if (!nativeQueueOf(api, id)) continue;
      const state = await listHostQueue(api, id);
      if (state) await this.reconcileHostQueueState(api, id, state.ids);
    }
  }

  private async reconcileHostQueueState(api: DeferredPaseo, agentId: string, activeIds: ReadonlySet<string>): Promise<void> {
    const store = await this.ledger.read();
    const missing = store.messages.filter(
      (entry) => entry.agentId === agentId && entry.hostQueued && !entry.held && !this.sendingIds.has(entry.messageId) && !activeIds.has(entry.sendId),
    );
    if (missing.length > 0) {
      const agent = await this.snapshot(api, agentId).catch(() => null);
      const outcome: DeferredReceipt["state"] = agent && agent.archivedAt ? "discarded" : "sent";
      await this.changeLedger((current) => {
        for (const candidate of missing) {
          const entry = current.messages.find((item) => item.messageId === candidate.messageId);
          if (entry && entry.hostQueued && !entry.held && !this.sendingIds.has(entry.messageId)) {
            this.settle(current, entry, outcome);
          }
        }
      });
    }
    const after = await this.ledger.read();
    if (!after.messages.some((entry) => entry.agentId === agentId && entry.hostQueued)) {
      this.dropHostQueueSubscription(agentId);
    }
  }

  /** Waiting, held and sending messages, plus what happened to messages in the last half hour; newest first. */
  async list(filter: { agentId?: string } = {}): Promise<DeferredView[]> {
    if (this.paseo) {
      await this.reconcileHostQueues(this.paseo, filter.agentId).catch(() => undefined);
    }
    const store = await this.ledger.read();
    const since = this.now() - LISTED_RECEIPT_MS;
    const views = [
      ...store.messages.map((entry) => this.messageView(entry)),
      ...store.receipts.filter((entry) => entry.at >= since).map((entry) => this.receiptView(entry)),
    ];
    return views.filter((entry) => !filter.agentId || entry.agentId === filter.agentId).sort((a, b) => b.createdAt - a.createdAt);
  }

  /** Drop a waiting or held message. One that is being sent right now cannot be taken back. */
  async cancel(messageId: string): Promise<DeferredView | null> {
    const existing = (await this.ledger.read()).messages.find((entry) => entry.messageId === messageId);
    if (!existing) return this.view(messageId);
    if (this.sendingIds.has(messageId)) throw new Error(note("tooLateToCancel"));

    let hostOutcome: DeferredReceipt["state"] | null = null;
    let hostNote: string | undefined;
    if (existing.hostQueued && this.paseo && nativeQueueOf(this.paseo, existing.agentId)) {
      const withdrawn = await withdrawFromHostQueue(this.paseo, existing.agentId, existing.sendId);
      if (withdrawn === "already_dispatching") throw new Error(note("tooLateToCancel"));
      if (withdrawn === "not_found") {
        // Already left the daemon's queue before cancel arrived: check if it landed in the timeline.
        const arrived = await arrivedInTimeline(this.paseo, existing, TIMELINE_PAGES, Number.POSITIVE_INFINITY, note("readTimelineTimeout")).catch(() => "absent" as const);
        if (arrived === "found" || arrived === "same") {
          hostOutcome = "sent";
          hostNote = arrived === "found" ? NOTES.found : NOTES.foundSame;
        }
      }
    }

    await this.changeLedger((store) => {
      const message = store.messages.find((entry) => entry.messageId === messageId);
      if (!message) return;
      if (this.sendingIds.has(messageId)) throw new Error(note("tooLateToCancel"));
      if (hostOutcome) this.settle(store, message, hostOutcome, hostNote);
      else if (message.outcome === "unknown") this.settle(store, message, "maybe-sent", NOTES.canceledUnknown);
      else if (message.outcome === "failed") this.settle(store, message, "canceled", NOTES.canceledFailed);
      else this.settle(store, message, "canceled");
    });

    const after = await this.ledger.read();
    if (!after.messages.some((entry) => entry.agentId === existing.agentId && entry.hostQueued)) {
      this.dropHostQueueSubscription(existing.agentId);
    }
    return this.view(messageId);
  }

  async resume(messageId: string, paseo?: DeferredPaseo | null, options: { now?: boolean } = {}): Promise<DeferredView | null> {
    this.use(paseo);
    const api = paseo ?? this.paseo;
    const message = (await this.ledger.read()).messages.find((entry) => entry.messageId === messageId);
    if (!message || this.sendingIds.has(messageId)) return this.view(messageId);
    if (this.now() - waitsFrom(message) > DAY) {
      await this.changeLedger((store) => {
        const current = store.messages.find((entry) => entry.messageId === messageId);
        if (current) this.settle(store, current, current.outcome === "unknown" ? "maybe-sent" : "expired", current.outcome === "unknown" ? NOTES["maybe-sent"] : expiryNote(current));
      });
      return this.view(messageId);
    }
    if (!api) throw new Error(note("notConnected"));
    const deadline = Date.now() + this.rpcBudgetMs;
    const agent = await this.snapshot(api, message.agentId, deadline);
    if (!agent || agent.archivedAt) {
      await this.settleAgent(message.agentId, "discarded");
      return this.view(messageId);
    }

    // Native Paseo 0.22 AgentQueue promotion path for `hostQueued` messages.
    if (message.hostQueued && nativeQueueOf(api, message.agentId)) {
      if (options.now) {
        const capabilities = await this.readCapabilities(api, Math.min(CAPABILITIES_WAIT_MS, Math.max(0, deadline - Date.now())));
        const behavior: "steer" | "interrupt" = canSteer(this.target(agent), capabilities.steerable, { ...capabilities, text: message.text }) ? "steer" : "interrupt";
        const promoted = await promoteInHostQueue(api, message.agentId, message.sendId, behavior);
        if (promoted === "promoted" || promoted === "already_dispatching" || promoted === "not_found") {
          await this.changeLedger((store) => {
            const current = store.messages.find((entry) => entry.messageId === messageId);
            if (current && !this.sendingIds.has(messageId)) this.settle(store, current, "sent");
          });
          return this.view(messageId);
        }
      }
      await this.reconcileHostQueues(api, message.agentId);
      return this.view(messageId);
    }

    let sendId = message.sendId;
    if (message.lastAttemptAt !== null) {
      const arrived = await arrivedInTimeline(api, message, RESUME_PAGES, deadline, note("readTimelineTimeout")).catch((error: unknown) => {
        this.log("could not read the timeline to resume a message", error);
        return "unreadable" as const;
      });
      if (arrived === "found" || arrived === "same") {
        await this.changeLedger((store) => {
          const current = store.messages.find((entry) => entry.messageId === messageId);
          if (current && !this.sendingIds.has(messageId)) this.settle(store, current, "sent", arrived === "found" ? NOTES.found : NOTES.foundSame);
        });
        return this.view(messageId);
      }
      const wait =
        arrived === "unreadable" || arrived === "slow" ? NOTES.unreadable
        : arrived === "long" ? NOTES.cannotTell
        : arrived === "strangers" ? NOTES.strangers
        : this.now() - message.lastAttemptAt < SETTLE_MS ? NOTES.settling
        : null;
      if (wait) {
        await this.changeLedger((store) => {
          const current = store.messages.find((entry) => entry.messageId === messageId);
          if (current?.held && !this.sendingIds.has(messageId)) Object.assign(current, { held: wait, heldAt: this.now() });
        });
        return this.view(messageId);
      }
      sendId = randomUUID();
    }
    await this.changeLedger((store) => {
      const current = store.messages.find((entry) => entry.messageId === messageId);
      if (!current || this.sendingIds.has(messageId)) return;
      const fresh = sendId !== current.sendId ? { sendId, priorIds: [...current.priorIds, current.sendId].slice(-MAX_PRIOR_IDS) } : {};
      Object.assign(current, { held: null, heldAt: null, attempts: 0, nextAt: 0, sendingAt: null, baseline: agent.lastUserMessageAt ?? null, direct: false, outcome: null, ...fresh });
      if (options.now && current.notBefore !== undefined) current.notBefore = this.now();
    });
    if (!busy(agent) && (options.now || !waiting(message, this.now()))) await briefly(this.deliver(message.agentId), Math.min(this.answerWaitMs, Math.max(0, deadline - Date.now())));
    this.schedule(this.pollMs);
    return this.view(messageId);
  }

  /** Send what can go now: reconcile host-queued messages, drop expired ones, then try each agent's oldest waiting message. */
  async flush(agentId?: string): Promise<void> {
    if (this.stopped || !this.paseo) return;
    await this.reconcileHostQueues(this.paseo, agentId).catch(() => undefined);
    const now = this.now();
    let store = await this.ledger.read();
    if (store.messages.some((entry) => now - waitsFrom(entry) > DAY)) {
      store = await this.changeLedger((current) => {
        for (const message of [...current.messages]) {
          if (now - waitsFrom(message) <= DAY || this.sendingIds.has(message.messageId)) continue;
          this.settle(current, message, message.outcome === "unknown" ? "maybe-sent" : "expired", message.outcome === "unknown" ? NOTES["maybe-sent"] : expiryNote(message));
        }
        return current;
      });
    }
    const agents = new Set(
      store.messages
        .filter((entry) => (!agentId || entry.agentId === agentId) && !entry.held && !entry.hostQueued && entry.nextAt <= now && !waiting(entry, now))
        .map((entry) => entry.agentId),
    );
    for (const id of agents) await this.deliver(id);
  }

  private queueForAgent(agentId: string): PQueue {
    let queue = this.agentQueues.get(agentId);
    if (!queue) {
      queue = new PQueue({ concurrency: 1 });
      this.agentQueues.set(agentId, queue);
    }
    return queue;
  }

  private cleanupAgentQueue(agentId: string, queue: PQueue): void {
    if (queue.size === 0 && queue.pending === 0 && this.agentQueues.get(agentId) === queue) {
      this.agentQueues.delete(agentId);
    }
  }

  private deliver(agentId: string): Promise<void> {
    const queue = this.queueForAgent(agentId);
    return queue.add(() => this.deliverNow(agentId)).finally(() => {
      this.cleanupAgentQueue(agentId, queue);
    });
  }

  private async exclusive<T>(agentId: string, work: () => Promise<T>): Promise<T | "busy"> {
    const until = Date.now() + SEND_QUEUE_WAIT_MS;
    for (;;) {
      const existing = this.agentQueues.get(agentId);
      if (!existing || (existing.pending === 0 && existing.size === 0)) break;
      const left = until - Date.now();
      if (left <= 0) return "busy";
      const idle = await within(existing.onIdle().then(() => true), left, () => new Error("busy")).catch(() => false);
      if (!idle) return "busy";
    }
    const queue = this.queueForAgent(agentId);
    if (queue.pending > 0 || queue.size > 0) return "busy";
    return queue.add(work).finally(() => {
      this.cleanupAgentQueue(agentId, queue);
    });
  }

  private async sendNow(paseo: DeferredPaseo, input: DeferredSendInput, key: string, commit: (view: DeferredView) => void, deadline: number): Promise<DeferredSendResult> {
    const { agentId, messageId } = input;
    const group = groupOf(input.group), guard = guardOf(input.guard);
    const lock = await this.locks.lockWithin(agentId, Math.min(SEND_QUEUE_WAIT_MS, Math.max(0, deadline - Date.now())));
    if (lock.kind === "busy") return { status: "busy", message: NOTES.busy };
    if (lock.kind === "error") return { status: "busy", message: NOTES.lockBusy };
    let claimed = false;
    try {
      const answered = group ? this.sameGroup(await this.ledger.read(), agentId, group) : null;
      if (answered) return { status: "existing", view: answered };
      const capabilities = await this.readCapabilities(paseo, Math.min(CAPABILITIES_WAIT_MS, Math.max(0, deadline - Date.now())));
      const agent = await this.snapshot(paseo, agentId, deadline);
      if (!agent || agent.archivedAt) return { status: "gone", message: NOTES.gone };
      if (guard) {
        let reason: string | null;
        try {
          reason = await this.checkGuard(agentId, guard, agent, deadline);
        } catch (error) {
          return { status: "busy", message: NOTES.guardUnknownBusy(errorText(error)) };
        }
        if (reason) return { status: "refused", message: NOTES.refused(reason) };
      }
      const plan = sendPlan(this.target(agent), { ...capabilities, what: input.what, text: input.text });
      if (plan.kind === "unavailable") return { status: "gone", message: NOTES.gone };
      const needed = consentFor(plan, permissionIds(agent.pendingPermissions), agent.activeTurn);
      if (needed && !coversConsent(input.consent, needed)) {
        return { status: "confirm", plan: { label: plan.label, note: plan.note ?? "", confirm: plan.confirm ?? plan.note ?? "" }, consent: needed };
      }
      if (this.stopped) return { status: "busy", message: NOTES.busy };
      if (Date.now() > deadline) return { status: "busy", message: NOTES.late };
      const behavior = plan.options?.activeTurnBehavior ?? "interrupt";
      const at = this.now();
      let mine = false;
      const message = await this.changeLedger((store): DeferredMessage | DeferredView | null => {
        const again = store.messages.find((entry) => entry.messageId === messageId);
        if (again) return again;
        if (store.receipts.some((entry) => entry.messageId === messageId)) return null;
        const existing = this.sameContent(store, agentId, key) ?? this.sameGroup(store, agentId, group);
        if (existing) return existing;
        this.checkRoom(store, agentId);
        const created: DeferredMessage = {
          messageId, agentId, key, source: (input.source ?? "").slice(0, 200), text: input.text, createdAt: at, baseline: agent.lastUserMessageAt ?? null,
          held: null, heldAt: null, attempts: 1, nextAt: 0, sendingAt: at, direct: true, behavior, outcome: null,
          sendId: messageId, priorIds: [], firstAttemptAt: at, lastAttemptAt: at, group, guard,
        };
        store.messages.push(created);
        mine = true;
        return created;
      });
      if (!message || !mine || !("text" in message)) {
        const view = !message ? await this.view(messageId) : "text" in message ? this.messageView(message) : message;
        return view ? { status: view.messageId === messageId ? answerFor(view) : "existing", view } : { status: "busy", message: NOTES.busy };
      }
      if (Date.now() > deadline) {
        await this.changeLedger((store) => {
          store.messages = store.messages.filter((entry) => entry.messageId !== messageId);
        });
        return { status: "busy", message: NOTES.late };
      }
      claimed = true;
      this.sendingIds.add(messageId);
      commit(this.messageView(message));
      if (this.stopped) throw Object.assign(new Error(NOTES.stopped), { pluginStopped: true });
      await within(paseo.agents.ref(agentId).send(input.text, { activeTurnBehavior: behavior, messageId }), SEND_TIMEOUT_MS, () => new OutcomeUnknown("send did not answer in time"));
      this.sendingIds.delete(messageId);
      await this.changeLedger((store) => {
        const entry = store.messages.find((candidate) => candidate.messageId === messageId);
        if (entry) this.settle(store, entry, "sent");
      });
      const view = await this.view(messageId);
      return view ? { status: answerFor(view), view } : { status: "sent", view: { ...this.messageView(message), state: "sent", note: NOTES.sent } };
    } catch (error) {
      if (!claimed) throw error;
      this.sendingIds.delete(messageId);
      const unknown = requestOutcome(error);
      const stopped = (error as { pluginStopped?: unknown } | null)?.pluginStopped === true;
      this.log(unknown ? "send outcome unknown; held for the user" : "send failed; held for the user", { agentId, messageId, error: errorText(error) });
      await this.changeLedger((store) => {
        const entry = store.messages.find((candidate) => candidate.messageId === messageId);
        if (!entry) return;
        Object.assign(entry, { held: unknown ? NOTES.unknown : stopped ? NOTES.stopped : NOTES.failed(failureText(error)), heldAt: this.now(), sendingAt: null, outcome: unknown ? "unknown" : "failed" });
        if (stopped) Object.assign(entry, { outcome: null, firstAttemptAt: null, lastAttemptAt: null });
      });
      this.schedule(this.pollMs);
      const view = await this.view(messageId);
      if (!view) throw error;
      return { status: answerFor(view), view };
    } finally {
      this.sendingIds.delete(messageId);
      lock.release();
    }
  }

  private async deliverNow(agentId: string): Promise<void> {
    const paseo = this.paseo;
    if (!paseo || this.stopped) return;
    const head = (await this.ledger.read()).messages.find((entry) => entry.agentId === agentId && !entry.held && !entry.hostQueued && !waiting(entry, this.now()));
    if (!head || head.nextAt > this.now()) return;
    if (head.direct) {
      await this.changeLedger((store) => {
        const message = store.messages.find((entry) => entry.messageId === head.messageId);
        if (message && message.direct && !message.held && !this.sendingIds.has(message.messageId)) Object.assign(message, { held: NOTES.unknown, heldAt: this.now(), sendingAt: null, outcome: "unknown" });
      });
      return;
    }
    const lock = await this.locks.lockAgent(agentId);
    if (lock.kind === "busy") return;
    if (lock.kind === "error") {
      const failures = (this.lockErrors.get(agentId) ?? 0) + 1;
      this.lockErrors.set(agentId, failures);
      if (failures >= MAX_LOCK_ERRORS) {
        this.lockErrors.delete(agentId);
        await this.changeLedger((store) => {
          const message = store.messages.find((entry) => entry.messageId === head.messageId);
          if (message && !message.held) Object.assign(message, { held: NOTES.lockHeld, heldAt: this.now() });
        });
      }
      return;
    }
    this.lockErrors.delete(agentId);
    let lockReleased = false;
    const releaseLock = () => {
      if (lockReleased) return;
      lockReleased = true;
      lock.release();
    };
    if (this.stopped) return void releaseLock();
    let claimed: DeferredMessage | null = null;
    let undo: Pick<DeferredMessage, "sendingAt" | "firstAttemptAt" | "lastAttemptAt"> | null = null;
    try {
      const agent = await this.snapshot(paseo, agentId);
      if (!agent || agent.archivedAt) return void (await this.settleAgent(agentId, "discarded"));
      if (busy(agent)) {
        // If a scheduled or previously permission-held message is now eligible for Paseo 0.22 native AgentQueue, hand it off.
        if (nativeQueueOf(paseo, agentId) && canDelegateToHostQueue(head, agent, this.now()) && head.sendingAt === null && (agent.lastUserMessageAt ?? null) === head.baseline) {
          releaseLock();
          await this.delegateToHostQueue(paseo, head);
        }
        return;
      }
      if (this.stopped) return;
      if (head.guard && !(await this.guarded(agentId, head, agent))) return;
      const current = agent.lastUserMessageAt ?? null;
      let own: boolean | null = null;
      if (head.sendingAt === null && current !== head.baseline) {
        const ids = new Set([...(await this.ledger.read()).sends.filter((send) => send.agentId === agentId).map((send) => send.messageId), ...lock.sent()]);
        own = await latestUserMessageIsOwn(paseo, agentId, ids, note("readTimelineTimeout"));
        if (this.stopped) return;
      }
      const claimedAt = this.now();
      claimed = await this.changeLedger((store) => {
        const message = store.messages.find((entry) => entry.messageId === head.messageId);
        if (!message || message.held || message.direct || message.hostQueued || waiting(message, claimedAt)) return null;
        if (message.sendingAt === null && current !== message.baseline) {
          if (own !== true) {
            for (const other of store.messages) {
              if (other.agentId !== agentId || other.held || other.direct || other.hostQueued || other.sendingAt !== null || other.baseline === current || waiting(other, claimedAt)) continue;
              const scheduled = other.notBefore !== undefined;
              Object.assign(other, { held: own === false ? (scheduled ? NOTES.movedOnScheduled : NOTES.movedOn) : scheduled ? NOTES.unsureScheduled : NOTES.unsure, heldAt: this.now() });
            }
            return null;
          }
          for (const other of store.messages) if (other.agentId === agentId && !other.held && !other.direct && other.sendingAt === null) other.baseline = current;
        }
        undo = { sendingAt: message.sendingAt, firstAttemptAt: message.firstAttemptAt, lastAttemptAt: message.lastAttemptAt };
        if (message.sendingAt === null) message.sendingAt = claimedAt;
        message.firstAttemptAt ??= claimedAt;
        message.lastAttemptAt = claimedAt;
        if (!store.sends.some((send) => send.messageId === message.sendId)) store.sends.push({ agentId, messageId: message.sendId, recordedAt: this.now() });
        return { ...message };
      });
      if (!claimed) return;
      lock.record(claimed.sendId);
      this.sendingIds.add(claimed.messageId);
      if (this.stopped) {
        const { messageId } = claimed;
        const before = undo;
        if (before) await this.changeLedger((store) => {
          const message = store.messages.find((entry) => entry.messageId === messageId);
          if (message) Object.assign(message, before);
        });
        return;
      }
      await within(
        paseo.agents.ref(agentId).send(claimed.text, { activeTurnBehavior: claimed.behavior, messageId: claimed.sendId }),
        SEND_TIMEOUT_MS,
        () => new OutcomeUnknown("send did not answer in time"),
      );
      const messageId = claimed.messageId;
      this.sendingIds.delete(messageId);
      await this.changeLedger((store) => {
        const message = store.messages.find((entry) => entry.messageId === messageId);
        if (message) this.settle(store, message, "sent");
      });
    } catch (error) {
      if (claimed) this.sendingIds.delete(claimed.messageId);
      if (claimed && requestOutcome(error)) {
        const messageId = claimed.messageId;
        this.log("delivery outcome unknown; held for the user", { agentId, messageId });
        await this.changeLedger((store) => {
          const message = store.messages.find((entry) => entry.messageId === messageId);
          if (message) Object.assign(message, { held: NOTES.unknown, heldAt: this.now(), outcome: "unknown" });
        });
        return;
      }
      if (!claimed) return void this.log("could not read the agent; will retry", error);
      const messageId = claimed.messageId;
      await this.changeLedger((store) => {
        const message = store.messages.find((entry) => entry.messageId === messageId);
        if (!message) return;
        message.attempts += 1;
        if (message.attempts >= MAX_ATTEMPTS) Object.assign(message, { held: NOTES.failedRepeatedly(failureText(error)), heldAt: this.now(), outcome: "failed" });
        else message.nextAt = this.now() + Math.min(60_000, 1_000 * 2 ** message.attempts);
      });
      this.log("send failed; will retry", error);
    } finally {
      if (claimed) this.sendingIds.delete(claimed.messageId);
      releaseLock();
    }
  }

  private lookForSent(): Promise<void> {
    return this.lookQueue.add(() => this.lookForSentNow());
  }

  private async lookForSentNow(): Promise<void> {
    const paseo = this.paseo;
    if (!paseo || this.stopped) return;
    const held = (await this.ledger.read()).messages.filter((entry) => entry.held && entry.outcome !== null && entry.lastAttemptAt !== null);
    for (const id of [...this.lookedAt.keys()]) if (!held.some((entry) => entry.messageId === id)) this.lookedAt.delete(id);
    let looks = 0;
    for (const message of held) {
      if (this.stopped || looks >= MAX_LOOKS) return;
      const now = this.now();
      if (now - (this.lookedAt.get(message.messageId) ?? Number.NEGATIVE_INFINITY) < LOOK_EVERY_MS) continue;
      this.lookedAt.set(message.messageId, now);
      looks += 1;
      try {
        const agent = await this.snapshot(paseo, message.agentId);
        if (!agent || agent.archivedAt || agent.status === "closed") continue;
        const arrived = await arrivedInTimeline(paseo, message, TIMELINE_PAGES, Number.POSITIVE_INFINITY, note("readTimelineTimeout"));
        if (arrived !== "found" && arrived !== "same") continue;
        await this.changeLedger((store) => {
          const entry = store.messages.find((candidate) => candidate.messageId === message.messageId);
          if (entry?.held && entry.outcome !== null && !this.sendingIds.has(entry.messageId)) this.settle(store, entry, "sent", arrived === "found" ? NOTES.found : NOTES.foundSame);
        });
      } catch (error) {
        this.log("could not look for a held message in the timeline", error);
      }
    }
  }

  private async snapshot(paseo: DeferredPaseo, agentId: string, deadline = Number.POSITIVE_INFINITY): Promise<DeferredAgentSnapshot | null> {
    const wait = Math.min(READ_TIMEOUT_MS, Math.max(0, deadline - Date.now()));
    const result = await within(paseo.agents.ref(agentId).refresh(), wait, () => new Error(note("readAgentTimeout")));
    return result?.agent ?? null;
  }

  private target(agent: DeferredAgentSnapshot): SendTarget {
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

  private async readCapabilities(paseo?: DeferredPaseo | null, ms = CAPABILITIES_WAIT_MS): Promise<SendCapabilitiesLike> {
    try {
      return (await within(Promise.resolve(this.capabilities(paseo)), ms, () => new Error("reading the send capabilities timed out"))) ?? {};
    } catch (error) {
      this.log("could not read the daemon's send capabilities; planning cautiously", error);
      return {};
    }
  }

  private sameContent(store: DeferredStore, agentId: string, key: string): DeferredView | null {
    const queued = store.messages.find((entry) => entry.agentId === agentId && entry.key === key);
    if (queued) return this.messageView(queued);
    const since = this.now() - RECENT_SAME_MS;
    for (let index = store.receipts.length - 1; index >= 0; index--) {
      const receipt = store.receipts[index];
      if (receipt && receipt.at >= since && receipt.agentId === agentId && receipt.key === key && (receipt.state === "sent" || receipt.state === "maybe-sent")) return this.receiptView(receipt);
    }
    return null;
  }

  private sameGroup(store: DeferredStore, agentId: string, group: string | null): DeferredView | null {
    if (!group) return null;
    const queued = store.messages.find((entry) => entry.agentId === agentId && entry.group === group);
    if (queued) return this.messageView(queued);
    for (let index = store.receipts.length - 1; index >= 0; index--) {
      const receipt = store.receipts[index];
      if (receipt && receipt.agentId === agentId && receipt.group === group && (receipt.state === "sent" || receipt.state === "maybe-sent")) return this.receiptView(receipt);
    }
    return null;
  }

  private async checkGuard(agentId: string, guard: DeferredGuard, agent: DeferredAgentSnapshot, deadline = Number.POSITIVE_INFINITY): Promise<string | null> {
    const check = this.guardCheck;
    if (!check) throw new Error(note("noGuardCheck"));
    const wait = Math.min(READ_TIMEOUT_MS, Math.max(0, deadline - Date.now()));
    const reason = await within(Promise.resolve().then(() => check({ agentId, guard, agent })), wait, () => new Error(note("checkTimeout")));
    return reason?.trim() || null;
  }

  private async guarded(agentId: string, head: DeferredMessage, agent: DeferredAgentSnapshot): Promise<boolean> {
    let verdict: { reason: string } | { unknown: string } | null = null;
    try {
      const reason = await this.checkGuard(agentId, head.guard ?? {}, agent);
      if (reason) verdict = { reason };
    } catch (error) {
      verdict = { unknown: errorText(error) };
    }
    if (!verdict) return true;
    const found = verdict;
    await this.changeLedger((store) => {
      const message = store.messages.find((entry) => entry.messageId === head.messageId);
      if (!message || message.held || message.direct || this.sendingIds.has(message.messageId)) return;
      if ("unknown" in found) Object.assign(message, { held: NOTES.guardHeld(found.unknown), heldAt: this.now() });
      else if (message.lastAttemptAt !== null) this.settle(store, message, "maybe-sent", NOTES.refusedAfterTry(found.reason));
      else this.settle(store, message, "discarded", NOTES.refused(found.reason));
    });
    return false;
  }

  private checkRoom(store: DeferredStore, agentId: string): void {
    if (store.messages.length >= MAX_MESSAGES) throw new Error(note("tooManyQueued"));
    if (store.messages.filter((entry) => entry.agentId === agentId).length >= MAX_PER_AGENT) throw new Error(note("tooManyForAgent"));
  }

  private settle(store: DeferredStore, message: DeferredMessage, state: DeferredReceipt["state"], text?: string): void {
    store.messages = store.messages.filter((entry) => entry !== message);
    store.receipts.push({
      messageId: message.messageId, agentId: message.agentId, key: message.key, group: message.group, source: message.source, preview: preview(message.text),
      createdAt: message.createdAt, state, at: this.now(), note: text ?? NOTES[state],
    });
  }

  private settleAgent(agentId: string, state: DeferredReceipt["state"]): Promise<void> {
    return this.changeLedger((store) => {
      for (const message of store.messages.filter((entry) => entry.agentId === agentId && !this.sendingIds.has(entry.messageId))) this.settle(store, message, state);
    });
  }

  private async view(messageId: string): Promise<DeferredView | null> {
    const store = await this.ledger.read();
    const message = store.messages.find((entry) => entry.messageId === messageId);
    if (message) return this.messageView(message);
    for (let index = store.receipts.length - 1; index >= 0; index--) {
      const receipt = store.receipts[index];
      if (receipt && receipt.messageId === messageId) return this.receiptView(receipt);
    }
    return null;
  }

  private messageView(message: DeferredMessage): DeferredView {
    const sending = !message.held && message.sendingAt !== null && (message.direct || this.sendingIds.has(message.messageId));
    return {
      messageId: message.messageId, agentId: message.agentId, key: message.key, source: message.source, preview: preview(message.text), createdAt: message.createdAt,
      at: message.heldAt ?? message.sendingAt ?? message.createdAt,
      state: message.held ? "held" : sending ? "sending" : "queued",
      note: message.held ?? (sending ? NOTES.sending : waiting(message, this.now()) ? NOTES.scheduled : NOTES.queued),
      ...(message.notBefore !== undefined ? { notBefore: message.notBefore } : {}),
    };
  }

  private receiptView(receipt: DeferredReceipt): DeferredView {
    const { messageId, agentId, key, source, preview: text, createdAt, at, state, note: receiptNote } = receipt;
    return { messageId, agentId, key, source, preview: text, createdAt, at, state, note: receiptNote };
  }

  private clearScheduledJob(): void {
    this.scheduledJob?.cancel();
    this.scheduledJob = null;
  }

  /** Schedules an exact one-shot wake timer for the earliest future `notBefore` deadline. */
  private scheduleAt(dueAt: number, force = false): void {
    if (this.stopped) return;
    if (!force && this.scheduledJob && dueAt >= this.scheduledJob.at) return;
    if (this.scheduledJob?.at === dueAt) return;
    const delta = dueAt - this.now();
    if (delta <= 5) {
      this.clearScheduledJob();
      this.schedule(0);
      return;
    }
    this.clearScheduledJob();
    const { cancel } = scheduleAt(Date.now() + delta, () => {
      this.scheduledJob = null;
      void this.tick();
    });
    this.scheduledJob = { at: dueAt, cancel };
  }

  private schedule(delay: number): void {
    if (this.stopped || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.tick();
    }, delay);
    (this.timer as { unref?: () => void }).unref?.();
  }

  private async tick(): Promise<void> {
    try {
      await this.flush();
      await this.lookForSent();
    } catch (error) {
      this.log("delivery failed", error);
    }
    if (this.stopped) return;
    const store = await this.ledger.read().catch(() => null), now = this.now();
    // Only poll aggressively while plugin-owned (non-host-queued) unscheduled messages are waiting;
    // daemon-owned `hostQueued` messages with active subscriptions only need the slow safety-net sweep.
    const needsFastPoll = !store || store.messages.some((entry) => !entry.held && !waiting(entry, now) && (!entry.hostQueued || !this.hostQueueSubs.has(entry.agentId)));
    const upcoming = store ? store.messages.filter((entry) => !entry.held && entry.notBefore !== undefined && entry.notBefore > now) : [];
    if (upcoming.length > 0) this.scheduleAt(Math.min(...upcoming.map((entry) => entry.notBefore!)), true);
    else this.clearScheduledJob();
    if (needsFastPoll) this.schedule(this.pollMs);
    else if (store.messages.some((entry) => entry.held || entry.notBefore === undefined || entry.notBefore <= now)) {
      this.schedule(HELD_POLL_MS);
    }
  }
}
