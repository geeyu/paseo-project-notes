import { dirname, join } from "node:path";
import {
  DeferredLedger,
  MAX_DEFERRED_TEXT,
  RECEIPT_MS,
  type DeferredAgentSnapshot,
  type DeferredGuard,
  type DeferredPaseo,
  type DeferredSendInput,
  type DeferredSendOptions,
  type DeferredSendResult,
  type DeferredState,
  type DeferredStore,
  type DeferredView,
  type SendCapabilitiesLike,
} from "./deferred-ledger";
import { AgentLockPool } from "./deferred-lock";
import { DeferredDelivery } from "./deferred-send/delivery";
import {
  MAX_SCHEDULE_MS,
  mirrorLedgerToUnifiedDb,
  note,
  RPC_BUDGET_MS,
  type DeferredRuntimeContext,
} from "./deferred-send/ledger-mirror";
import { DeferredWatcher } from "./deferred-send/watcher";

export { MAX_DEFERRED_TEXT, MAX_SCHEDULE_MS };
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
export class DeferredSend {
  private readonly ledger: DeferredLedger;
  private readonly locks: AgentLockPool;
  private readonly delivery: DeferredDelivery;
  private readonly watcher: DeferredWatcher;
  private readonly ledgerFile: string;
  private paseo: DeferredPaseo | null = null;
  private stopped = false;

  constructor(options: DeferredSendOptions) {
    const now = options.now ?? Date.now;
    const log = options.log ?? ((message, detail) => console.warn(`deferred-send: ${message}`, detail ?? ""));
    this.ledgerFile = options.file;
    this.ledger = new DeferredLedger(options.file, now, log, () => note("tooManyQueued"));
    const lockDir = options.lockDirectory ?? join(dirname(dirname(options.file)), ".deferred-send-locks");
    this.locks = new AgentLockPool(lockDir, RECEIPT_MS, now, log, () => note("lockUnusable"));

    const ctx: DeferredRuntimeContext = {
      ledger: this.ledger,
      locks: this.locks,
      sendingIds: new Set<string>(),
      capabilities: options.capabilities ?? (() => ({})),
      pollMs: options.pollMs ?? 5_000,
      answerWaitMs: options.answerWaitMs ?? 5_000,
      sendWaitMs: options.sendWaitMs ?? 20_000,
      rpcBudgetMs: options.rpcBudgetMs ?? RPC_BUDGET_MS,
      now,
      log,
      guardCheck: options.guard ?? null,
      getPaseo: () => this.paseo,
      use: (paseo) => this.use(paseo),
      isStopped: () => this.stopped,
      changeLedger: (update) => this.changeLedger(update),
    };

    this.watcher = new DeferredWatcher(ctx, (agentId) => this.delivery.deliver(agentId));
    this.delivery = new DeferredDelivery(ctx, {
      ensureHostQueueSubscription: (api, agentId) => this.watcher.ensureHostQueueSubscription(api, agentId),
      hasHostQueueSubscription: (agentId) => this.watcher.hasHostQueueSubscription(agentId),
      schedule: (delay) => this.watcher.schedule(delay),
      scheduleAt: (dueAt, force) => this.watcher.scheduleAt(dueAt, force),
    });
  }

  private async changeLedger<T>(update: (store: DeferredStore) => T): Promise<T> {
    let snapshot: DeferredStore | null = null;
    const result = await this.ledger.change((store) => {
      const value = update(store);
      snapshot = store;
      return value;
    });
    if (snapshot && !this.stopped) mirrorLedgerToUnifiedDb(this.ledgerFile, snapshot);
    return result;
  }

  /** Remember an API handle from any RPC or hook context: after a reload the queue has none until one arrives. */
  use(paseo: DeferredPaseo | null | undefined): void {
    if (!paseo || this.stopped) return;
    const first = !this.paseo;
    this.paseo = paseo;
    if (first) this.watcher.schedule(0);
  }

  /** From an existing turn-ended or permission-resolved hook: look at this agent shortly, before the next poll. */
  notify(agentId: string, paseo?: DeferredPaseo | null): void {
    this.watcher.notify(agentId, paseo);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.locks.stop();
    await Promise.allSettled([
      this.delivery.waitIdle(),
      this.watcher.stopTimersAndQueues(),
    ]);
  }

  send(input: DeferredSendInput, paseo?: DeferredPaseo | null): Promise<DeferredSendResult> {
    return this.delivery.send(input, paseo);
  }

  enqueue(
    input: Pick<DeferredSendInput, "agentId" | "text" | "messageId" | "source" | "key" | "group" | "guard" | "notBefore">,
    paseo?: DeferredPaseo | null,
  ): Promise<DeferredView> {
    return this.delivery.enqueue(input, paseo);
  }

  list(filter: { agentId?: string } = {}): Promise<DeferredView[]> {
    return this.watcher.list(filter);
  }

  cancel(messageId: string): Promise<DeferredView | null> {
    return this.watcher.cancel(messageId);
  }

  resume(messageId: string, paseo?: DeferredPaseo | null, options: { now?: boolean } = {}): Promise<DeferredView | null> {
    return this.watcher.resume(messageId, paseo, options);
  }

  flush(agentId?: string): Promise<void> {
    return this.watcher.flush(agentId);
  }

  /** Read-only view of the active wake schedule, forwarded from the internal watcher. */
  get scheduledJob(): { at: number } | null {
    return this.watcher.currentScheduledJob;
  }
}
