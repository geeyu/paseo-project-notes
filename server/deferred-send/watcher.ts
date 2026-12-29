import { randomUUID } from "node:crypto";
import PQueue from "p-queue";
import { canSteer } from "../../shared/send-plan";
import {
  listHostQueue,
  nativeQueueOf,
  promoteInHostQueue,
  subscribeHostQueue,
  withdrawFromHostQueue,
} from "../deferred-host-queue";
import {
  DAY,
  MAX_PRIOR_IDS,
  type DeferredPaseo,
  type DeferredReceipt,
  type DeferredView,
} from "../deferred-ledger";
import {
  RESUME_PAGES,
  TIMELINE_PAGES,
  arrivedInTimeline,
  briefly,
} from "../deferred-timeline";
import {
  busy,
  CAPABILITIES_WAIT_MS,
  expiryNote,
  HELD_POLL_MS,
  LISTED_RECEIPT_MS,
  LOOK_EVERY_MS,
  MAX_LOOKS,
  MAX_TIMEOUT_MS,
  messageView,
  note,
  NOTES,
  readCapabilitiesWithTimeout,
  receiptView,
  SETTLE_MS,
  settleAgentMessages,
  settleMessage,
  snapshotAgent,
  toSendTarget,
  viewMessageById,
  waiting,
  waitsFrom,
  type DeferredRuntimeContext,
} from "./ledger-mirror";

/** One-shot timer that segments delays beyond Node's 32-bit `setTimeout` limit, with `unref()` and `cancel()`. */
function scheduleSegmentedTimer(atMs: number, cb: () => void): { cancel: () => void } {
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

/**
 * Manages polling/scheduled wake timers, Paseo 0.22 native AgentQueue subscriptions,
 * timeline recovery sweeps, and user-facing queue lifecycle operations (`list`, `cancel`, `resume`, `flush`).
 */
export class DeferredWatcher {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private readonly notifyTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Exact one-shot segmented wake timer for the earliest pending `notBefore` schedule. */
  private scheduledJob: { at: number; cancel: () => void } | null = null;

  /** Read-only snapshot of the currently scheduled wake timer (used by diagnostics and ordering tests). */
  get currentScheduledJob(): { at: number } | null {
    return this.scheduledJob ? { at: this.scheduledJob.at } : null;
  }
  private readonly lookedAt = new Map<string, number>();
  /** Live Paseo 0.22 native `AgentQueue` subscriptions keyed by agentId. */
  private readonly hostQueueSubs = new Map<string, () => void>();
  private readonly lookQueue = new PQueue({ concurrency: 1 });

  constructor(
    private readonly ctx: DeferredRuntimeContext,
    private readonly deliverAgent: (agentId: string) => Promise<void>,
  ) {}

  notify(agentId: string, paseo?: DeferredPaseo | null): void {
    this.ctx.use(paseo);
    if (this.ctx.isStopped() || this.ctx.ledger.hasMessages === false) return;
    const existing = this.notifyTimers.get(agentId);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      if (this.notifyTimers.get(agentId) === timer) {
        this.notifyTimers.delete(agentId);
      }
      if (this.ctx.isStopped()) return;
      void this.flush(agentId).catch((error) => this.ctx.log("delivery failed", error));
    }, 400);
    this.notifyTimers.set(agentId, timer);
    (timer as { unref?: () => void }).unref?.();
  }

  hasHostQueueSubscription(agentId: string): boolean {
    return this.hostQueueSubs.has(agentId);
  }

  ensureHostQueueSubscription(api: DeferredPaseo, agentId: string): void {
    if (this.ctx.isStopped() || this.hostQueueSubs.has(agentId)) return;
    const off = subscribeHostQueue(
      api,
      agentId,
      (state) => { void this.reconcileHostQueueState(api, agentId, state.ids).catch((error) => this.ctx.log("queue reconcile failed", error)); },
      (error) => this.ctx.log("native queue subscription error", error),
    );
    if (off) this.hostQueueSubs.set(agentId, off);
  }

  dropHostQueueSubscription(agentId: string): void {
    const off = this.hostQueueSubs.get(agentId);
    if (!off) return;
    this.hostQueueSubs.delete(agentId);
    try { off(); } catch { /* already unsubscribed */ }
  }

  async reconcileHostQueues(api: DeferredPaseo, agentId?: string): Promise<void> {
    const store = await this.ctx.ledger.read();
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
    const store = await this.ctx.ledger.read();
    const missing = store.messages.filter(
      (entry) => entry.agentId === agentId && entry.hostQueued && !entry.held && !this.ctx.sendingIds.has(entry.messageId) && !activeIds.has(entry.sendId),
    );
    if (missing.length > 0) {
      const agent = await snapshotAgent(api, agentId).catch(() => null);
      const outcome: DeferredReceipt["state"] = agent && agent.archivedAt ? "discarded" : "sent";
      await this.ctx.changeLedger((current) => {
        for (const candidate of missing) {
          const entry = current.messages.find((item) => item.messageId === candidate.messageId);
          if (entry && entry.hostQueued && !entry.held && !this.ctx.sendingIds.has(entry.messageId)) {
            settleMessage(this.ctx, current, entry, outcome);
          }
        }
      });
    }
    const after = await this.ctx.ledger.read();
    if (!after.messages.some((entry) => entry.agentId === agentId && entry.hostQueued)) {
      this.dropHostQueueSubscription(agentId);
    }
  }

  /** Waiting, held and sending messages, plus what happened to messages in the last half hour; newest first. */
  async list(filter: { agentId?: string } = {}): Promise<DeferredView[]> {
    const paseo = this.ctx.getPaseo();
    if (paseo) {
      await this.reconcileHostQueues(paseo, filter.agentId).catch(() => undefined);
    }
    const store = await this.ctx.ledger.read();
    const since = this.ctx.now() - LISTED_RECEIPT_MS;
    const views = [
      ...store.messages.map((entry) => messageView(this.ctx, entry)),
      ...store.receipts.filter((entry) => entry.at >= since).map((entry) => receiptView(entry)),
    ];
    return views.filter((entry) => !filter.agentId || entry.agentId === filter.agentId).sort((a, b) => b.createdAt - a.createdAt);
  }

  /** Drop a waiting or held message. One that is being sent right now cannot be taken back. */
  async cancel(messageId: string): Promise<DeferredView | null> {
    const existing = (await this.ctx.ledger.read()).messages.find((entry) => entry.messageId === messageId);
    if (!existing) return viewMessageById(this.ctx, messageId);
    if (this.ctx.sendingIds.has(messageId)) throw new Error(note("tooLateToCancel"));

    let hostOutcome: DeferredReceipt["state"] | null = null;
    let hostNote: string | undefined;
    const paseo = this.ctx.getPaseo();
    if (existing.hostQueued && paseo && nativeQueueOf(paseo, existing.agentId)) {
      const withdrawn = await withdrawFromHostQueue(paseo, existing.agentId, existing.sendId);
      if (withdrawn === "already_dispatching") throw new Error(note("tooLateToCancel"));
      if (withdrawn === "not_found") {
        const arrived = await arrivedInTimeline(paseo, existing, TIMELINE_PAGES, Number.POSITIVE_INFINITY, note("readTimelineTimeout")).catch(() => "absent" as const);
        if (arrived === "found" || arrived === "same") {
          hostOutcome = "sent";
          hostNote = arrived === "found" ? NOTES.found : NOTES.foundSame;
        }
      }
    }

    await this.ctx.changeLedger((store) => {
      const message = store.messages.find((entry) => entry.messageId === messageId);
      if (!message) return;
      if (this.ctx.sendingIds.has(messageId)) throw new Error(note("tooLateToCancel"));
      if (hostOutcome) settleMessage(this.ctx, store, message, hostOutcome, hostNote);
      else if (message.outcome === "unknown") settleMessage(this.ctx, store, message, "maybe-sent", NOTES.canceledUnknown);
      else if (message.outcome === "failed") settleMessage(this.ctx, store, message, "canceled", NOTES.canceledFailed);
      else settleMessage(this.ctx, store, message, "canceled");
    });

    const after = await this.ctx.ledger.read();
    if (!after.messages.some((entry) => entry.agentId === existing.agentId && entry.hostQueued)) {
      this.dropHostQueueSubscription(existing.agentId);
    }
    return viewMessageById(this.ctx, messageId);
  }

  async resume(messageId: string, paseo?: DeferredPaseo | null, options: { now?: boolean } = {}): Promise<DeferredView | null> {
    this.ctx.use(paseo);
    const api = paseo ?? this.ctx.getPaseo();
    const message = (await this.ctx.ledger.read()).messages.find((entry) => entry.messageId === messageId);
    if (!message || this.ctx.sendingIds.has(messageId)) return viewMessageById(this.ctx, messageId);
    if (this.ctx.now() - waitsFrom(message) > DAY) {
      await this.ctx.changeLedger((store) => {
        const current = store.messages.find((entry) => entry.messageId === messageId);
        if (current) settleMessage(this.ctx, store, current, current.outcome === "unknown" ? "maybe-sent" : "expired", current.outcome === "unknown" ? NOTES["maybe-sent"] : expiryNote(current));
      });
      return viewMessageById(this.ctx, messageId);
    }
    if (!api) throw new Error(note("notConnected"));
    const deadline = Date.now() + this.ctx.rpcBudgetMs;
    const agent = await snapshotAgent(api, message.agentId, deadline);
    if (!agent || agent.archivedAt) {
      await settleAgentMessages(this.ctx, message.agentId, "discarded");
      return viewMessageById(this.ctx, messageId);
    }

    if (message.hostQueued && nativeQueueOf(api, message.agentId)) {
      if (options.now) {
        const capabilities = await readCapabilitiesWithTimeout(this.ctx, api, Math.min(CAPABILITIES_WAIT_MS, Math.max(0, deadline - Date.now())));
        const behavior: "steer" | "interrupt" = canSteer(toSendTarget(agent), capabilities.steerable, { ...capabilities, text: message.text }) ? "steer" : "interrupt";
        const promoted = await promoteInHostQueue(api, message.agentId, message.sendId, behavior);
        if (promoted === "promoted" || promoted === "already_dispatching" || promoted === "not_found") {
          await this.ctx.changeLedger((store) => {
            const current = store.messages.find((entry) => entry.messageId === messageId);
            if (current && !this.ctx.sendingIds.has(messageId)) settleMessage(this.ctx, store, current, "sent");
          });
          return viewMessageById(this.ctx, messageId);
        }
      }
      await this.reconcileHostQueues(api, message.agentId);
      return viewMessageById(this.ctx, messageId);
    }

    let sendId = message.sendId;
    if (message.lastAttemptAt !== null) {
      const arrived = await arrivedInTimeline(api, message, RESUME_PAGES, deadline, note("readTimelineTimeout")).catch((error: unknown) => {
        this.ctx.log("could not read the timeline to resume a message", error);
        return "unreadable" as const;
      });
      if (arrived === "found" || arrived === "same") {
        await this.ctx.changeLedger((store) => {
          const current = store.messages.find((entry) => entry.messageId === messageId);
          if (current && !this.ctx.sendingIds.has(messageId)) settleMessage(this.ctx, store, current, "sent", arrived === "found" ? NOTES.found : NOTES.foundSame);
        });
        return viewMessageById(this.ctx, messageId);
      }
      const wait =
        arrived === "unreadable" || arrived === "slow" ? NOTES.unreadable
        : arrived === "long" ? NOTES.cannotTell
        : arrived === "strangers" ? NOTES.strangers
        : this.ctx.now() - message.lastAttemptAt < SETTLE_MS ? NOTES.settling
        : null;
      if (wait) {
        await this.ctx.changeLedger((store) => {
          const current = store.messages.find((entry) => entry.messageId === messageId);
          if (current?.held && !this.ctx.sendingIds.has(messageId)) Object.assign(current, { held: wait, heldAt: this.ctx.now() });
        });
        return viewMessageById(this.ctx, messageId);
      }
      sendId = randomUUID();
    }
    await this.ctx.changeLedger((store) => {
      const current = store.messages.find((entry) => entry.messageId === messageId);
      if (!current || this.ctx.sendingIds.has(messageId)) return;
      const fresh = sendId !== current.sendId ? { sendId, priorIds: [...current.priorIds, current.sendId].slice(-MAX_PRIOR_IDS) } : {};
      Object.assign(current, { held: null, heldAt: null, attempts: 0, nextAt: 0, sendingAt: null, baseline: agent.lastUserMessageAt ?? null, direct: false, outcome: null, ...fresh });
      if (options.now && current.notBefore !== undefined) current.notBefore = this.ctx.now();
    });
    if (!busy(agent) && (options.now || !waiting(message, this.ctx.now()))) {
      await briefly(this.deliverAgent(message.agentId), Math.min(this.ctx.answerWaitMs, Math.max(0, deadline - Date.now())));
    }
    this.schedule(this.ctx.pollMs);
    return viewMessageById(this.ctx, messageId);
  }

  /** Send what can go now: reconcile host-queued messages, drop expired ones, then try each agent's oldest waiting message. */
  async flush(agentId?: string): Promise<void> {
    const paseo = this.ctx.getPaseo();
    if (this.ctx.isStopped() || !paseo) return;
    await this.reconcileHostQueues(paseo, agentId).catch(() => undefined);
    const now = this.ctx.now();
    let store = await this.ctx.ledger.read();
    if (store.messages.some((entry) => now - waitsFrom(entry) > DAY)) {
      store = await this.ctx.changeLedger((current) => {
        for (const message of [...current.messages]) {
          if (now - waitsFrom(message) <= DAY || this.ctx.sendingIds.has(message.messageId)) continue;
          settleMessage(this.ctx, current, message, message.outcome === "unknown" ? "maybe-sent" : "expired", message.outcome === "unknown" ? NOTES["maybe-sent"] : expiryNote(message));
        }
        return current;
      });
    }
    const agents = new Set(
      store.messages
        .filter((entry) => (!agentId || entry.agentId === agentId) && !entry.held && !entry.hostQueued && entry.nextAt <= now && !waiting(entry, now))
        .map((entry) => entry.agentId),
    );
    for (const id of agents) await this.deliverAgent(id);
  }

  private lookForSent(): Promise<void> {
    return this.lookQueue.add(() => this.lookForSentNow());
  }

  private async lookForSentNow(): Promise<void> {
    const paseo = this.ctx.getPaseo();
    if (!paseo || this.ctx.isStopped()) return;
    const held = (await this.ctx.ledger.read()).messages.filter((entry) => entry.held && entry.outcome !== null && entry.lastAttemptAt !== null);
    for (const id of [...this.lookedAt.keys()]) if (!held.some((entry) => entry.messageId === id)) this.lookedAt.delete(id);
    let looks = 0;
    for (const message of held) {
      if (this.ctx.isStopped() || looks >= MAX_LOOKS) return;
      const now = this.ctx.now();
      if (now - (this.lookedAt.get(message.messageId) ?? Number.NEGATIVE_INFINITY) < LOOK_EVERY_MS) continue;
      this.lookedAt.set(message.messageId, now);
      looks += 1;
      try {
        const agent = await snapshotAgent(paseo, message.agentId);
        if (!agent || agent.archivedAt || agent.status === "closed") continue;
        const arrived = await arrivedInTimeline(paseo, message, TIMELINE_PAGES, Number.POSITIVE_INFINITY, note("readTimelineTimeout"));
        if (arrived !== "found" && arrived !== "same") continue;
        await this.ctx.changeLedger((store) => {
          const entry = store.messages.find((candidate) => candidate.messageId === message.messageId);
          if (entry?.held && entry.outcome !== null && !this.ctx.sendingIds.has(entry.messageId)) {
            settleMessage(this.ctx, store, entry, "sent", arrived === "found" ? NOTES.found : NOTES.foundSame);
          }
        });
      } catch (error) {
        this.ctx.log("could not look for a held message in the timeline", error);
      }
    }
  }

  clearScheduledJob(): void {
    this.scheduledJob?.cancel();
    this.scheduledJob = null;
  }

  /** Schedules an exact one-shot wake timer for the earliest future `notBefore` deadline. */
  scheduleAt(dueAt: number, force = false): void {
    if (this.ctx.isStopped()) return;
    if (!force && this.scheduledJob && dueAt >= this.scheduledJob.at) return;
    if (this.scheduledJob?.at === dueAt) return;
    const delta = dueAt - this.ctx.now();
    if (delta <= 5) {
      this.clearScheduledJob();
      this.schedule(0);
      return;
    }
    this.clearScheduledJob();
    const { cancel } = scheduleSegmentedTimer(Date.now() + delta, () => {
      this.scheduledJob = null;
      void this.tick();
    });
    this.scheduledJob = { at: dueAt, cancel };
  }

  schedule(delay: number): void {
    if (this.ctx.isStopped() || this.timer) return;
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
      this.ctx.log("delivery failed", error);
    }
    if (this.ctx.isStopped()) return;
    const store = await this.ctx.ledger.read().catch(() => null), now = this.ctx.now();
    const needsFastPoll = !store || store.messages.some((entry) => !entry.held && !waiting(entry, now) && (!entry.hostQueued || !this.hostQueueSubs.has(entry.agentId)));
    const upcoming = store ? store.messages.filter((entry) => !entry.held && entry.notBefore !== undefined && entry.notBefore > now) : [];
    if (upcoming.length > 0) this.scheduleAt(Math.min(...upcoming.map((entry) => entry.notBefore!)), true);
    else this.clearScheduledJob();
    if (needsFastPoll) this.schedule(this.ctx.pollMs);
    else if (store.messages.some((entry) => entry.held || entry.notBefore === undefined || entry.notBefore <= now)) {
      this.schedule(HELD_POLL_MS);
    }
  }

  stopTimersAndQueues(): Promise<void> {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    for (const timer of this.notifyTimers.values()) clearTimeout(timer);
    this.notifyTimers.clear();
    this.clearScheduledJob();
    for (const off of this.hostQueueSubs.values()) {
      try { off(); } catch { /* already unsubscribed */ }
    }
    this.hostQueueSubs.clear();
    return this.lookQueue.onIdle();
  }
}
