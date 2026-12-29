import { LRUCache } from "lru-cache";
import PQueue from "p-queue";
import { consentFor, coversConsent, permissionIds, sendPlan } from "../../shared/send-plan";
import {
  canDelegateToHostQueue,
  enqueueToHostQueue,
  nativeQueueOf,
} from "../deferred-host-queue";
import {
  MAX_DEFERRED_TEXT,
  groupOf,
  guardOf,
  keyOf,
  type DeferredMessage,
  type DeferredPaseo,
  type DeferredReceipt,
  type DeferredSendInput,
  type DeferredSendResult,
  type DeferredView,
} from "../deferred-ledger";
import {
  OutcomeUnknown,
  briefly,
  errorText,
  latestUserMessageIsOwn,
  within,
} from "../deferred-timeline";
import {
  answerFor,
  busy,
  CAPABILITIES_WAIT_MS,
  checkGuardCondition,
  checkRoom,
  ClaimRegistry,
  evaluateDeliveryGuard,
  failureText,
  HELD_POLL_MS,
  MAX_ATTEMPTS,
  MAX_LOCK_ERRORS,
  MAX_SCHEDULE_MS,
  messageView,
  note,
  NOTES,
  preview,
  readCapabilitiesWithTimeout,
  receiptView,
  requestOutcome,
  sameContent,
  sameGroup,
  SCHEDULE_SLACK_MS,
  SEND_QUEUE_WAIT_MS,
  SEND_TIMEOUT_MS,
  settleAgentMessages,
  settleMessage,
  snapshotAgent,
  toSendTarget,
  viewMessageById,
  waiting,
  type DeferredRuntimeContext,
} from "./ledger-mirror";
import {
  applyDeferredEvent,
  transitionStoredMessage,
  type DeferredSendClaimSnapshot,
} from "./state-machine";

export interface DeliverySchedulerHooks {
  ensureHostQueueSubscription(api: DeferredPaseo, agentId: string): void;
  hasHostQueueSubscription(agentId: string): boolean;
  schedule(delay: number): void;
  scheduleAt(dueAt: number, force?: boolean): void;
}

/** Handles direct sends, queued enqueues, native AgentQueue delegation, per-agent serialization, and turn-end delivery. */
export class DeferredDelivery {
  private readonly agentQueues = new Map<string, PQueue>();
  private readonly lockErrors = new LRUCache<string, number>({ max: 512 });
  private readonly claims = new ClaimRegistry();

  constructor(
    private readonly ctx: DeferredRuntimeContext,
    private readonly hooks: DeliverySchedulerHooks,
  ) {}

  waitIdle(): Promise<PromiseSettledResult<void>[]> {
    return Promise.allSettled([...this.agentQueues.values()].map((queue) => queue.onIdle()));
  }

  async send(input: DeferredSendInput, paseo?: DeferredPaseo | null): Promise<DeferredSendResult> {
    this.ctx.use(paseo);
    const api = paseo ?? this.ctx.getPaseo();
    if (!api) throw new Error(note("notConnected"));
    if (!input.text.trim()) throw new Error(note("empty"));
    if (input.text.length > MAX_DEFERRED_TEXT) throw new Error(note("tooLong"));
    const key = keyOf(input.messageId, input.text, input.key), group = groupOf(input.group);
    const deadline = Date.now() + this.ctx.rpcBudgetMs;
    for (;;) {
      const known = await viewMessageById(this.ctx, input.messageId);
      if (known) return { status: answerFor(known), view: known };
      const store = await this.ctx.ledger.read();
      const other = sameContent(this.ctx, store, input.agentId, key) ?? sameGroup(this.ctx, store, input.agentId, group);
      if (other) return { status: "existing", view: other };
      const claim = await this.claims.claim(input.agentId, group ? ["group", group] : [key], input.messageId, deadline, () => this.sendClaimed(api, input, key, deadline));
      if (claim === "late") return { status: "busy", message: NOTES.busy };
      if (claim.claimed) return claim.value;
      const first = await viewMessageById(this.ctx, claim.messageId);
      if (first) return { status: first.messageId === input.messageId ? answerFor(first) : "existing", view: first };
    }
  }

  async enqueue(
    input: Pick<DeferredSendInput, "agentId" | "text" | "messageId" | "source" | "key" | "group" | "guard" | "notBefore">,
    paseo?: DeferredPaseo | null,
  ): Promise<DeferredView> {
    this.ctx.use(paseo);
    const api = paseo ?? this.ctx.getPaseo();
    if (!api) throw new Error(note("notConnected"));
    if (!input.text.trim()) throw new Error(note("empty"));
    if (input.text.length > MAX_DEFERRED_TEXT) throw new Error(note("tooLongToQueue"));
    if (input.notBefore !== undefined && input.notBefore !== null) {
      if (!Number.isFinite(input.notBefore)) throw new Error(note("badSchedule"));
      if (input.notBefore > this.ctx.now() + MAX_SCHEDULE_MS + SCHEDULE_SLACK_MS) throw new Error(note("tooFarAhead"));
    }
    const key = keyOf(input.messageId, input.text, input.key), group = groupOf(input.group);
    const deadline = Date.now() + this.ctx.rpcBudgetMs;
    for (;;) {
      const known = await viewMessageById(this.ctx, input.messageId);
      if (known) return known;
      const claim = await this.claims.claim(input.agentId, group ? ["group", group] : [key], input.messageId, deadline, () => this.enqueueClaimed(api, input, key, group, deadline));
      if (claim === "late") throw new Error(NOTES.busy);
      if (claim.claimed) return claim.value;
      const first = await viewMessageById(this.ctx, claim.messageId);
      if (first) return first;
    }
  }

  deliver(agentId: string): Promise<void> {
    const queue = this.queueForAgent(agentId);
    return queue.add(() => this.deliverNow(agentId)).finally(() => {
      this.cleanupAgentQueue(agentId, queue);
    });
  }

  private async sendClaimed(api: DeferredPaseo, input: DeferredSendInput, key: string, deadline: number): Promise<DeferredSendResult> {
    const answerBy = Math.min(deadline, deadline - this.ctx.rpcBudgetMs + this.ctx.sendWaitMs);
    let commit: (view: DeferredView) => void = () => undefined;
    const committed = new Promise<DeferredView>((resolve) => { commit = resolve; });
    const outcome = this.exclusive(input.agentId, () => this.sendNow(api, input, key, commit, deadline));
    const first = await Promise.race([outcome, committed.then((view) => ({ status: "sending" as const, view }))]);
    if (first === "busy") return { status: "busy", message: NOTES.busy };
    if (first.status !== "sending") return first;
    const settled = await within(outcome, Math.max(0, answerBy - Date.now()), () => new Error("still sending")).catch(() => null);
    if (settled && settled !== "busy") return settled;
    const view = await within(viewMessageById(this.ctx, input.messageId), Math.max(0, deadline - Date.now()), () => new Error("late")).catch(() => null);
    return view ? { status: answerFor(view), view } : first;
  }

  private async enqueueClaimed(
    api: DeferredPaseo,
    input: Pick<DeferredSendInput, "agentId" | "text" | "messageId" | "source" | "guard" | "notBefore">,
    key: string,
    group: string | null,
    deadline: number,
  ): Promise<DeferredView> {
    const agent = await snapshotAgent(api, input.agentId, deadline);
    if (!agent || agent.archivedAt) throw new Error(note("goneCannotQueue"));
    const guard = guardOf(input.guard);
    let verdict: { reason: string } | { unknown: string } | null = null;
    if (guard) {
      try {
        const reason = await checkGuardCondition(this.ctx, input.agentId, guard, agent, deadline);
        if (reason) verdict = { reason };
      } catch (error) {
        verdict = { unknown: errorText(error) };
      }
    }
    const unknown = verdict && "unknown" in verdict ? NOTES.guardHeld(verdict.unknown) : null;
    const queued = await this.ctx.changeLedger((store): DeferredMessage | DeferredView => {
      const again = store.messages.find((entry) => entry.messageId === input.messageId);
      if (again) return again;
      const existing = sameContent(this.ctx, store, input.agentId, key) ?? sameGroup(this.ctx, store, input.agentId, group);
      if (existing) return existing;
      if (verdict && "reason" in verdict) {
        const receipt: DeferredReceipt = {
          messageId: input.messageId, agentId: input.agentId, key, group, source: (input.source ?? "").slice(0, 200), preview: preview(input.text),
          createdAt: this.ctx.now(), state: "discarded", at: this.ctx.now(), note: NOTES.refused(verdict.reason),
        };
        store.receipts.push(receipt);
        return receiptView(receipt);
      }
      checkRoom(store, input.agentId);
      const message: DeferredMessage = {
        messageId: input.messageId, agentId: input.agentId, key, source: (input.source ?? "").slice(0, 200), text: input.text,
        createdAt: this.ctx.now(), baseline: agent.lastUserMessageAt ?? null, held: unknown, heldAt: unknown ? this.ctx.now() : null, attempts: 0, nextAt: 0, sendingAt: null,
        direct: false, behavior: "steer", outcome: null, sendId: input.messageId, priorIds: [], firstAttemptAt: null, lastAttemptAt: null, group, guard,
        ...(typeof input.notBefore === "number" && input.notBefore > this.ctx.now() ? { notBefore: input.notBefore } : {}),
      };
      store.messages.push(message);
      return message;
    });
    if (!("text" in queued)) return queued;

    if (nativeQueueOf(api, queued.agentId) && canDelegateToHostQueue(queued, agent, this.ctx.now())) {
      await briefly(this.delegateToHostQueue(api, queued), Math.min(this.ctx.answerWaitMs, Math.max(0, deadline - Date.now())));
      const current = await viewMessageById(this.ctx, input.messageId);
      if (current?.state === "queued") this.hooks.schedule(this.hooks.hasHostQueueSubscription(queued.agentId) ? HELD_POLL_MS : this.ctx.pollMs);
      return current ?? messageView(this.ctx, queued);
    }

    const scheduled = waiting(queued, this.ctx.now());
    if (!busy(agent) && !scheduled) await briefly(this.deliver(queued.agentId), Math.min(this.ctx.answerWaitMs, Math.max(0, deadline - Date.now())));
    if (scheduled) this.hooks.scheduleAt(queued.notBefore!);
    else this.hooks.schedule(this.ctx.pollMs);
    return (await viewMessageById(this.ctx, input.messageId)) ?? messageView(this.ctx, queued);
  }

  /** Hands a queued ledger item to Paseo 0.22's native `AgentQueue` (`activeTurnBehavior: "queue"`). */
  private async delegateToHostQueue(api: DeferredPaseo, message: DeferredMessage): Promise<void> {
    if (this.ctx.isStopped() || this.ctx.sendingIds.has(message.messageId)) return;
    const at = this.ctx.now();
    this.ctx.sendingIds.add(message.messageId);
    try {
      await this.ctx.changeLedger((store) => {
        const entry = transitionStoredMessage(
          store,
          message.messageId,
          { type: "record_attempt", at },
          (candidate) => !candidate.held && !candidate.hostQueued,
        );
        if (!entry) return;
        if (!store.sends.some((send) => send.messageId === entry.sendId)) store.sends.push({ agentId: entry.agentId, messageId: entry.sendId, recordedAt: at });
      });
      const result = await enqueueToHostQueue(api, message.agentId, message.text, message.sendId, SEND_TIMEOUT_MS);
      this.ctx.sendingIds.delete(message.messageId);
      if (result.status === "dispatched") {
        await this.ctx.changeLedger((store) => {
          const entry = store.messages.find((candidate) => candidate.messageId === message.messageId);
          if (entry) settleMessage(this.ctx, store, entry, "sent");
        });
      } else {
        await this.ctx.changeLedger((store) => {
          transitionStoredMessage(store, message.messageId, { type: "mark_host_queued" }, (candidate) => !candidate.held);
        });
        this.hooks.ensureHostQueueSubscription(api, message.agentId);
      }
    } catch (error) {
      this.ctx.sendingIds.delete(message.messageId);
      if (requestOutcome(error)) {
        this.ctx.log("native queue handoff outcome unknown; held for the user", { agentId: message.agentId, messageId: message.messageId });
        await this.ctx.changeLedger((store) => {
          transitionStoredMessage(store, message.messageId, {
            type: "hold_unknown",
            note: NOTES.unknown,
            at: this.ctx.now(),
          });
        });
      } else {
        this.ctx.log("native queue handoff fell back to plugin queue", { agentId: message.agentId, messageId: message.messageId, error: errorText(error) });
      }
    } finally {
      this.ctx.sendingIds.delete(message.messageId);
    }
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

  private async sendNow(
    paseo: DeferredPaseo,
    input: DeferredSendInput,
    key: string,
    commit: (view: DeferredView) => void,
    deadline: number,
  ): Promise<DeferredSendResult> {
    const { agentId, messageId } = input;
    const group = groupOf(input.group), guard = guardOf(input.guard);
    const lock = await this.ctx.locks.lockWithin(agentId, Math.min(SEND_QUEUE_WAIT_MS, Math.max(0, deadline - Date.now())));
    if (lock.kind === "busy") return { status: "busy", message: NOTES.busy };
    if (lock.kind === "error") return { status: "busy", message: NOTES.lockBusy };
    let claimed = false;
    try {
      const answered = group ? sameGroup(this.ctx, await this.ctx.ledger.read(), agentId, group) : null;
      if (answered) return { status: "existing", view: answered };
      const capabilities = await readCapabilitiesWithTimeout(this.ctx, paseo, Math.min(CAPABILITIES_WAIT_MS, Math.max(0, deadline - Date.now())));
      const agent = await snapshotAgent(paseo, agentId, deadline);
      if (!agent || agent.archivedAt) return { status: "gone", message: NOTES.gone };
      if (guard) {
        let reason: string | null;
        try {
          reason = await checkGuardCondition(this.ctx, agentId, guard, agent, deadline);
        } catch (error) {
          return { status: "busy", message: NOTES.guardUnknownBusy(errorText(error)) };
        }
        if (reason) return { status: "refused", message: NOTES.refused(reason) };
      }
      const plan = sendPlan(toSendTarget(agent), { ...capabilities, what: input.what, text: input.text });
      if (plan.kind === "unavailable") return { status: "gone", message: NOTES.gone };
      const needed = consentFor(plan, permissionIds(agent.pendingPermissions), agent.activeTurn);
      if (needed && !coversConsent(input.consent, needed)) {
        return { status: "confirm", plan: { label: plan.label, note: plan.note ?? "", confirm: plan.confirm ?? plan.note ?? "" }, consent: needed };
      }
      if (this.ctx.isStopped()) return { status: "busy", message: NOTES.busy };
      if (Date.now() > deadline) return { status: "busy", message: NOTES.late };
      const behavior = plan.options?.activeTurnBehavior ?? "interrupt";
      const at = this.ctx.now();
      let mine = false;
      const message = await this.ctx.changeLedger((store): DeferredMessage | DeferredView | null => {
        const again = store.messages.find((entry) => entry.messageId === messageId);
        if (again) return again;
        if (store.receipts.some((entry) => entry.messageId === messageId)) return null;
        const existing = sameContent(this.ctx, store, agentId, key) ?? sameGroup(this.ctx, store, agentId, group);
        if (existing) return existing;
        checkRoom(store, agentId);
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
        const view = !message ? await viewMessageById(this.ctx, messageId) : "text" in message ? messageView(this.ctx, message) : message;
        return view ? { status: view.messageId === messageId ? answerFor(view) : "existing", view } : { status: "busy", message: NOTES.busy };
      }
      if (Date.now() > deadline) {
        await this.ctx.changeLedger((store) => {
          store.messages = store.messages.filter((entry) => entry.messageId !== messageId);
        });
        return { status: "busy", message: NOTES.late };
      }
      claimed = true;
      this.ctx.sendingIds.add(messageId);
      commit(messageView(this.ctx, message));
      if (this.ctx.isStopped()) throw Object.assign(new Error(NOTES.stopped), { pluginStopped: true });
      await within(paseo.agents.ref(agentId).send(input.text, { activeTurnBehavior: behavior, messageId }), SEND_TIMEOUT_MS, () => new OutcomeUnknown("send did not answer in time"));
      this.ctx.sendingIds.delete(messageId);
      await this.ctx.changeLedger((store) => {
        const entry = store.messages.find((candidate) => candidate.messageId === messageId);
        if (entry) settleMessage(this.ctx, store, entry, "sent");
      });
      const view = await viewMessageById(this.ctx, messageId);
      return view ? { status: answerFor(view), view } : { status: "sent", view: { ...messageView(this.ctx, message), state: "sent", note: NOTES.sent } };
    } catch (error) {
      if (!claimed) throw error;
      this.ctx.sendingIds.delete(messageId);
      const unknown = requestOutcome(error);
      const stopped = (error as { pluginStopped?: unknown } | null)?.pluginStopped === true;
      this.ctx.log(unknown ? "send outcome unknown; held for the user" : "send failed; held for the user", { agentId, messageId, error: errorText(error) });
      await this.ctx.changeLedger((store) => {
        const at = this.ctx.now();
        if (stopped) {
          transitionStoredMessage(store, messageId, { type: "hold_stopped", note: NOTES.stopped, at });
        } else if (unknown) {
          transitionStoredMessage(store, messageId, { type: "hold_unknown", note: NOTES.unknown, at, clearSending: true });
        } else {
          transitionStoredMessage(store, messageId, { type: "hold_failed", note: NOTES.failed(failureText(error)), at, clearSending: true });
        }
      });
      this.hooks.schedule(this.ctx.pollMs);
      const view = await viewMessageById(this.ctx, messageId);
      if (!view) throw error;
      return { status: answerFor(view), view };
    } finally {
      this.ctx.sendingIds.delete(messageId);
      lock.release();
    }
  }

  private async deliverNow(agentId: string): Promise<void> {
    const paseo = this.ctx.getPaseo();
    if (!paseo || this.ctx.isStopped()) return;
    const head = (await this.ctx.ledger.read()).messages.find((entry) => entry.agentId === agentId && !entry.held && !entry.hostQueued && !waiting(entry, this.ctx.now()));
    if (!head || head.nextAt > this.ctx.now()) return;
    if (head.direct) {
      await this.ctx.changeLedger((store) => {
        transitionStoredMessage(
          store,
          head.messageId,
          { type: "hold_unknown", note: NOTES.unknown, at: this.ctx.now(), clearSending: true },
          (message) => message.direct && !message.held && !this.ctx.sendingIds.has(message.messageId),
        );
      });
      return;
    }
    const lock = await this.ctx.locks.lockAgent(agentId);
    if (lock.kind === "busy") return;
    if (lock.kind === "error") {
      const failures = (this.lockErrors.get(agentId) ?? 0) + 1;
      this.lockErrors.set(agentId, failures);
      if (failures >= MAX_LOCK_ERRORS) {
        this.lockErrors.delete(agentId);
        await this.ctx.changeLedger((store) => {
          transitionStoredMessage(
            store,
            head.messageId,
            { type: "hold_reason", note: NOTES.lockHeld, at: this.ctx.now() },
            (message) => !message.held,
          );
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
    if (this.ctx.isStopped()) return void releaseLock();
    let claimed: DeferredMessage | null = null;
    let undo: DeferredSendClaimSnapshot | null = null;
    try {
      const agent = await snapshotAgent(paseo, agentId);
      if (!agent || agent.archivedAt) return void (await settleAgentMessages(this.ctx, agentId, "discarded"));
      if (busy(agent)) {
        if (nativeQueueOf(paseo, agentId) && canDelegateToHostQueue(head, agent, this.ctx.now()) && head.sendingAt === null && (agent.lastUserMessageAt ?? null) === head.baseline) {
          releaseLock();
          await this.delegateToHostQueue(paseo, head);
        }
        return;
      }
      if (this.ctx.isStopped()) return;
      if (head.guard && !(await evaluateDeliveryGuard(this.ctx, agentId, head, agent))) return;
      const current = agent.lastUserMessageAt ?? null;
      let own: boolean | null = null;
      if (head.sendingAt === null && current !== head.baseline) {
        const ids = new Set([...(await this.ctx.ledger.read()).sends.filter((send) => send.agentId === agentId).map((send) => send.messageId), ...lock.sent()]);
        own = await latestUserMessageIsOwn(paseo, agentId, ids, note("readTimelineTimeout"));
        if (this.ctx.isStopped()) return;
      }
      const claimedAt = this.ctx.now();
      claimed = await this.ctx.changeLedger((store) => {
        const index = store.messages.findIndex((entry) => entry.messageId === head.messageId);
        const message = index >= 0 ? store.messages[index]! : null;
        if (!message || message.held || message.direct || message.hostQueued || waiting(message, claimedAt)) return null;
        if (message.sendingAt === null && current !== message.baseline) {
          if (own !== true) {
            const heldAt = this.ctx.now();
            for (let i = 0; i < store.messages.length; i++) {
              const other = store.messages[i]!;
              if (other.agentId !== agentId || other.held || other.direct || other.hostQueued || other.sendingAt !== null || other.baseline === current || waiting(other, claimedAt)) continue;
              const scheduled = other.notBefore !== undefined;
              const reason = own === false
                ? (scheduled ? NOTES.movedOnScheduled : NOTES.movedOn)
                : (scheduled ? NOTES.unsureScheduled : NOTES.unsure);
              store.messages[i] = applyDeferredEvent(other, { type: "hold_reason", note: reason, at: heldAt });
            }
            return null;
          }
          for (let i = 0; i < store.messages.length; i++) {
            const other = store.messages[i]!;
            if (other.agentId === agentId && !other.held && !other.direct && other.sendingAt === null) {
              store.messages[i] = applyDeferredEvent(other, { type: "advance_baseline", baseline: current });
            }
          }
        }
        const latest = store.messages[index]!;
        undo = { sendingAt: latest.sendingAt, firstAttemptAt: latest.firstAttemptAt, lastAttemptAt: latest.lastAttemptAt };
        const next = applyDeferredEvent(latest, { type: "claim_send", at: claimedAt });
        store.messages[index] = next;
        if (!store.sends.some((send) => send.messageId === next.sendId)) store.sends.push({ agentId, messageId: next.sendId, recordedAt: this.ctx.now() });
        return { ...next };
      });
      if (!claimed) return;
      lock.record(claimed.sendId);
      this.ctx.sendingIds.add(claimed.messageId);
      if (this.ctx.isStopped()) {
        const { messageId } = claimed;
        const before = undo;
        if (before) await this.ctx.changeLedger((store) => {
          transitionStoredMessage(store, messageId, { type: "clear_sending", restore: before });
        });
        return;
      }
      await within(
        paseo.agents.ref(agentId).send(claimed.text, { activeTurnBehavior: claimed.behavior, messageId: claimed.sendId }),
        SEND_TIMEOUT_MS,
        () => new OutcomeUnknown("send did not answer in time"),
      );
      const messageId = claimed.messageId;
      this.ctx.sendingIds.delete(messageId);
      await this.ctx.changeLedger((store) => {
        const message = store.messages.find((entry) => entry.messageId === messageId);
        if (message) settleMessage(this.ctx, store, message, "sent");
      });
    } catch (error) {
      if (claimed) this.ctx.sendingIds.delete(claimed.messageId);
      if (claimed && requestOutcome(error)) {
        const messageId = claimed.messageId;
        this.ctx.log("delivery outcome unknown; held for the user", { agentId, messageId });
        await this.ctx.changeLedger((store) => {
          transitionStoredMessage(store, messageId, { type: "hold_unknown", note: NOTES.unknown, at: this.ctx.now() });
        });
        return;
      }
      if (!claimed) return void this.ctx.log("could not read the agent; will retry", error);
      const messageId = claimed.messageId;
      await this.ctx.changeLedger((store) => {
        transitionStoredMessage(store, messageId, {
          type: "retry_backoff",
          at: this.ctx.now(),
          maxAttempts: MAX_ATTEMPTS,
          failureNote: NOTES.failedRepeatedly(failureText(error)),
        });
      });
      this.ctx.log("send failed; will retry", error);
    } finally {
      if (claimed) this.ctx.sendingIds.delete(claimed.messageId);
      releaseLock();
    }
  }
}
