import { randomUUID } from "node:crypto";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import PQueue from "p-queue";
import { pluginDataRoot } from "./store";
import { isBusyError } from "./store/schema";
import { isInUnifiedTx, openUnifiedDb, registerAfterCommit, withUnifiedTx } from "./unified-db";

export type OutboxEventStatus = "pending" | "processing" | "completed" | "failed";
export interface OutboxDeferResult { deferMs: number; reason?: string }
export interface EnqueueOutboxOptions { dedupeKey?: string | null; delayMs?: number; db?: DatabaseSync }
export interface EnqueueOutboxResult { id: string; enqueued: boolean; deduplicated: boolean }
export interface OutboxDrainResult { processed: number; succeeded: number; retried: number; failed: number; deferred?: number }
export type OutboxHandler<T = unknown> = (payload: T, event: OutboxEventRecord<T>) => Promise<void | OutboxDeferResult> | void | OutboxDeferResult;

export interface OutboxEventRecord<T = unknown> {
  id: string; kind: string; dedupeKey: string | null; payload: T; status: OutboxEventStatus;
  attempts: number; lastError: string | null; nextAttemptAt: number; createdAt: string; updatedAt: string;
}

export interface TransactionalOutboxOptions {
  db?: DatabaseSync; rootDir?: string; env?: Record<string, string | undefined>;
  maxAttempts?: number; baseBackoffMs?: number; maxBackoffMs?: number;
  pruneMaxAgeMs?: number; pruneMaxKeep?: number; processingLeaseMs?: number;
  now?: () => number; onError?: (error: unknown, event: OutboxEventRecord) => void;
}

/** Signals that an outbox handler should be postponed without consuming retry attempts or triggering `onError`. */
export class OutboxDeferError extends Error {
  readonly deferMs: number;
  constructor(deferMs: number, message = "Outbox event deferred") {
    super(message);
    this.name = "OutboxDeferError";
    this.deferMs = Math.max(1, Math.floor(deferMs));
  }
}

interface OutboxRow {
  id: string; kind: string; dedupe_key: string | null; payload_json: string; status: OutboxEventStatus;
  attempts: number; last_error: string | null; next_attempt_at: number; created_at: string; updated_at: string;
}

const DRAIN_BATCH_LIMIT = 50;
const PROJECT_ACTION_CARD_PENDING_TTL_MS = 24 * 60 * 60 * 1000;

function rowToRecord<T = unknown>(row: OutboxRow): OutboxEventRecord<T> {
  let payload: T;
  try { payload = JSON.parse(row.payload_json) as T; } catch { payload = null as T; }
  return {
    id: row.id, kind: row.kind, dedupeKey: row.dedupe_key, payload, status: row.status,
    attempts: row.attempts, lastError: row.last_error, nextAttemptAt: row.next_attempt_at,
    createdAt: row.created_at, updatedAt: row.updated_at,
  };
}

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error ?? "Unknown outbox error")).slice(0, 500);

/** SQLite-backed Transactional Outbox with `p-queue` serial draining, dedupe-key idempotency, and backoff retries. */
export class TransactionalOutbox {
  private readonly explicitDb: DatabaseSync | null;
  private readonly rootDir: string;
  private readonly env?: Record<string, string | undefined>;
  private readonly maxAttempts: number;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly pruneMaxAgeMs: number;
  private readonly pruneMaxKeep: number;
  private readonly processingLeaseMs: number;
  private readonly now: () => number;
  private readonly onError?: (error: unknown, event: OutboxEventRecord) => void;
  private readonly handlers = new Map<string, OutboxHandler<any>>();
  private readonly queue = new PQueue({ concurrency: 1 });
  private readonly ownProcessingIds = new Set<string>();
  private readonly ownClaimedIds = new Set<string>();
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private drainScheduled = false;
  private wakeScheduled = false;
  private started = false;
  private stopped = false;

  constructor(options: TransactionalOutboxOptions = {}) {
    this.explicitDb = options.db ?? null;
    this.env = options.env;
    this.rootDir = options.rootDir ?? pluginDataRoot(options.env);
    this.maxAttempts = Math.max(1, options.maxAttempts ?? 3);
    this.baseBackoffMs = Math.max(1, options.baseBackoffMs ?? 500);
    this.maxBackoffMs = Math.max(this.baseBackoffMs, options.maxBackoffMs ?? 30_000);
    this.pruneMaxAgeMs = Math.max(0, options.pruneMaxAgeMs ?? 24 * 60 * 60 * 1000);
    this.pruneMaxKeep = Math.max(0, options.pruneMaxKeep ?? 200);
    this.processingLeaseMs = Math.max(1_000, options.processingLeaseMs ?? 60_000);
    this.now = options.now ?? Date.now;
    this.onError = options.onError;
  }

  private getDb(override?: DatabaseSync): DatabaseSync {
    return override ?? this.explicitDb ?? openUnifiedDb(this.rootDir, this.env);
  }

  private execTx(db: DatabaseSync, sql: string, ...params: SQLInputValue[]): number {
    return withUnifiedTx(db, () => Number(db.prepare(sql).run(...params).changes ?? 0));
  }

  registerHandler<T = unknown>(kind: string, fn: OutboxHandler<T>): () => void {
    const key = kind.trim();
    if (!key) throw new Error("Outbox handler kind must be non-empty");
    this.handlers.set(key, fn);
    if (this.started && !this.stopped) this.scheduleNextWake();
    return () => { if (this.handlers.get(key) === fn) this.handlers.delete(key); };
  }

  /** Atomically enqueues an event, deduplicating only against queued `pending` rows sharing `(kind, dedupeKey)`. */
  enqueue<T = unknown>(kind: string, payload: T, options: EnqueueOutboxOptions = {}): EnqueueOutboxResult {
    const cleanKind = kind.trim();
    if (!cleanKind) throw new Error("Outbox event kind must be non-empty");
    const dedupeKey = options.dedupeKey?.trim() || null;
    const db = this.getDb(options.db);
    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();
    const delayMs = Math.max(0, options.delayMs ?? 0);

    const result = withUnifiedTx(db, (): EnqueueOutboxResult => {
      if (dedupeKey) {
        const existing = db.prepare("SELECT id FROM outbox_events WHERE kind = ? AND dedupe_key = ? AND status = 'pending' LIMIT 1").get(cleanKind, dedupeKey) as { id: string } | undefined;
        if (existing) return { id: existing.id, enqueued: false, deduplicated: true };
      }
      const id = randomUUID();
      db.prepare("INSERT INTO outbox_events (id, kind, dedupe_key, payload_json, status, attempts, last_error, next_attempt_at, created_at, updated_at) VALUES (?, ?, ?, ?, 'pending', 0, NULL, ?, ?, ?)")
        .run(id, cleanKind, dedupeKey, JSON.stringify(payload), nowMs + delayMs, nowIso, nowIso);
      return { id, enqueued: true, deduplicated: false };
    });

    if (result.enqueued && this.started && !this.stopped && this.handlers.has(cleanKind)) {
      const trigger = () => {
        if (!this.started || this.stopped || !this.handlers.has(cleanKind)) return;
        if (delayMs === 0) this.scheduleMicrotask("drain");
        else this.scheduleNextWake();
      };
      if (options.db || isInUnifiedTx(db)) registerAfterCommit(db, trigger);
      else trigger();
    }
    return result;
  }

  private scheduleMicrotask(mode: "drain" | "wake"): void {
    const flag = mode === "drain" ? "drainScheduled" : "wakeScheduled";
    if (this[flag]) return;
    this[flag] = true;
    queueMicrotask(() => {
      this[flag] = false;
      if (!this.started || this.stopped) return;
      if (mode === "drain") void this.drain().catch(() => undefined);
      else this.scheduleNextWake();
    });
  }

  private reclaimStaleProcessing(db: DatabaseSync, includeOwnClaimed = false): number {
    if (isInUnifiedTx(db)) return 0;
    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();
    const cutoffIso = new Date(nowMs - this.processingLeaseMs).toISOString();
    return withUnifiedTx(db, () => {
      const staleRows = db.prepare("SELECT id FROM outbox_events WHERE status = 'processing' AND updated_at < ?").all(cutoffIso) as Array<{ id: string }>;
      const candidates = new Set<string>(staleRows.map(r => r.id));
      if (includeOwnClaimed) for (const id of this.ownClaimedIds) candidates.add(id);
      if (candidates.size === 0) return 0;
      const resetStmt = db.prepare("UPDATE outbox_events SET status = 'pending', updated_at = ? WHERE id = ? AND status = 'processing'");
      let reclaimed = 0;
      for (const id of candidates) {
        if (this.ownProcessingIds.has(id)) continue;
        reclaimed += Number(resetStmt.run(nowIso, id).changes ?? 0);
        this.ownClaimedIds.delete(id);
      }
      return reclaimed;
    });
  }

  start(): void {
    if (this.started && !this.stopped) return;
    this.stopped = false;
    this.started = true;
    try { this.reclaimStaleProcessing(this.getDb(), true); }
    catch (error) {
      if (!isBusyError(error)) throw error;
      this.scheduleNextWake(this.baseBackoffMs);
      return;
    }
    this.scheduleNextWake();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.started = false;
    this.clearTimer();
    await this.queue.onIdle();
  }

  hasPendingTimer(): boolean { return this.retryTimer !== null; }

  wakeNow(kind?: string): void {
    if (this.stopped) return;
    const db = this.getDb();
    if (isInUnifiedTx(db)) { this.scheduleMicrotask("wake"); return; }
    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();
    const cleanKind = kind?.trim() || null;
    const sql = `UPDATE outbox_events SET next_attempt_at = ?, updated_at = ? WHERE status = 'pending'${cleanKind ? " AND kind = ?" : ""} AND next_attempt_at > ?`;
    this.execTx(db, sql, ...(cleanKind ? [nowMs, nowIso, cleanKind, nowMs] : [nowMs, nowIso, nowMs]));
    if (this.started && !this.stopped && (!cleanKind || this.handlers.has(cleanKind))) {
      this.clearTimer();
      this.scheduleMicrotask("drain");
    }
  }

  pruneCompleted(maxAgeMs = this.pruneMaxAgeMs, maxKeep = this.pruneMaxKeep): number {
    const db = this.getDb();
    if (isInUnifiedTx(db)) return 0;
    const safeMaxKeep = Math.max(0, Math.floor(maxKeep));
    const cutoffIso = new Date(this.now() - Math.max(0, Math.floor(maxAgeMs))).toISOString();
    const expiredCardCutoffIso = new Date(this.now() - PROJECT_ACTION_CARD_PENDING_TTL_MS).toISOString();
    return withUnifiedTx(db, () => {
      let deleted = Number(db.prepare("DELETE FROM outbox_events WHERE status IN ('completed', 'failed') AND updated_at < ?").run(cutoffIso).changes ?? 0);
      const countRow = db.prepare("SELECT COUNT(*) AS cnt FROM outbox_events WHERE status IN ('completed', 'failed')").get() as { cnt?: number } | undefined;
      if (Number(countRow?.cnt ?? 0) > safeMaxKeep) {
        deleted += Number(
          db.prepare("DELETE FROM outbox_events WHERE id IN (SELECT id FROM outbox_events WHERE status IN ('completed', 'failed') ORDER BY updated_at DESC, created_at DESC, rowid DESC LIMIT -1 OFFSET ?)")
            .run(safeMaxKeep).changes ?? 0,
        );
      }
      deleted += Number(
        db
          .prepare("DELETE FROM outbox_events WHERE kind = 'workspace.project_action_card' AND status = 'pending' AND created_at < ?")
          .run(expiredCardCutoffIso).changes ?? 0,
      );
      return deleted;
    });
  }

  drain(): Promise<OutboxDrainResult> {
    return this.stopped ? Promise.resolve({ processed: 0, succeeded: 0, retried: 0, failed: 0 }) : this.queue.add(() => this.drainSerial());
  }

  getEvent<T = unknown>(id: string): OutboxEventRecord<T> | null {
    const row = this.getDb().prepare("SELECT * FROM outbox_events WHERE id = ?").get(id) as OutboxRow | undefined;
    return row ? rowToRecord<T>(row) : null;
  }

  listEvents(filter: { status?: OutboxEventStatus; kind?: string; limit?: number } = {}): OutboxEventRecord[] {
    const clauses: string[] = [];
    const params: SQLInputValue[] = [];
    if (filter.status) { clauses.push("status = ?"); params.push(filter.status); }
    if (filter.kind) { clauses.push("kind = ?"); params.push(filter.kind); }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    params.push(Math.max(1, Math.min(500, filter.limit ?? 100)));
    return (this.getDb().prepare(`SELECT * FROM outbox_events ${where} ORDER BY created_at ASC, id ASC LIMIT ?`).all(...params) as unknown as OutboxRow[]).map(r => rowToRecord(r));
  }

  private deferEvent(db: DatabaseSync, id: string, deferMs: number, summary: OutboxDrainResult): void {
    const nowMs = this.now();
    this.execTx(db, "UPDATE outbox_events SET status = 'pending', next_attempt_at = ?, updated_at = ? WHERE id = ?", nowMs + Math.max(1, Math.floor(deferMs)), new Date(nowMs).toISOString(), id);
    this.ownClaimedIds.delete(id);
    summary.deferred = (summary.deferred ?? 0) + 1;
  }

  private async drainSerial(): Promise<OutboxDrainResult> {
    const summary: OutboxDrainResult = { processed: 0, succeeded: 0, retried: 0, failed: 0 };
    if (this.stopped || this.handlers.size === 0) return summary;

    let transientBackoffMs: number | undefined;
    try {
      const db = this.getDb();
      if (isInUnifiedTx(db)) {
        if (this.started && !this.stopped) this.scheduleMicrotask("drain");
        return summary;
      }
      this.reclaimStaleProcessing(db, false);

      for (;;) {
        if (this.stopped || this.handlers.size === 0) break;
        const kinds = [...this.handlers.keys()];
        const ph = kinds.map(() => "?").join(", ");
        const dueRows = db
          .prepare(`SELECT * FROM outbox_events WHERE status = 'pending' AND next_attempt_at <= ? AND kind IN (${ph}) ORDER BY next_attempt_at ASC, created_at ASC LIMIT ?`)
          .all(this.now(), ...kinds, DRAIN_BATCH_LIMIT) as unknown as OutboxRow[];
        if (dueRows.length === 0) break;

        for (const row of dueRows) {
          if (this.stopped) break;
          const handler = this.handlers.get(row.kind);
          if (!handler) continue;
          const claimedAtIso = new Date(this.now()).toISOString();
          if (this.execTx(db, "UPDATE outbox_events SET status = 'processing', updated_at = ? WHERE id = ? AND status = 'pending'", claimedAtIso, row.id) === 0) continue;

          const event = rowToRecord({ ...row, status: "processing", updated_at: claimedAtIso });
          summary.processed += 1;
          this.ownProcessingIds.add(event.id);
          this.ownClaimedIds.add(event.id);

          try {
            const outcome = await handler(event.payload, event);
            if (outcome && typeof outcome === "object" && typeof outcome.deferMs === "number" && Number.isFinite(outcome.deferMs) && outcome.deferMs > 0) {
              this.deferEvent(db, event.id, outcome.deferMs, summary);
              continue;
            }
            this.execTx(db, "UPDATE outbox_events SET status = 'completed', last_error = NULL, updated_at = ? WHERE id = ?", new Date(this.now()).toISOString(), event.id);
            this.ownClaimedIds.delete(event.id);
            summary.succeeded += 1;
          } catch (error) {
            if (isBusyError(error)) throw error;
            if (error instanceof OutboxDeferError) { this.deferEvent(db, event.id, error.deferMs, summary); continue; }
            const nextAttempts = event.attempts + 1;
            const errMsg = errorMessage(error);
            const failNowMs = this.now();
            this.onError?.(error, { ...event, attempts: nextAttempts, lastError: errMsg });

            const failed = nextAttempts >= this.maxAttempts;
            const nextAttemptAt = failed ? event.nextAttemptAt : failNowMs + Math.min(this.maxBackoffMs, this.baseBackoffMs * (2 ** (nextAttempts - 1)));
            this.execTx(
              db,
              "UPDATE outbox_events SET status = ?, attempts = ?, last_error = ?, next_attempt_at = ?, updated_at = ? WHERE id = ?",
              failed ? "failed" : "pending", nextAttempts, errMsg, nextAttemptAt, new Date(failNowMs).toISOString(), event.id,
            );
            this.ownClaimedIds.delete(event.id);
            if (failed) summary.failed += 1; else summary.retried += 1;
          } finally {
            this.ownProcessingIds.delete(event.id);
          }
        }
      }
      if (summary.succeeded > 0 || summary.failed > 0) this.pruneCompleted();
    } catch (error) {
      transientBackoffMs = this.baseBackoffMs;
      if (!isBusyError(error)) throw error;
    } finally {
      if (this.started && !this.stopped) this.scheduleNextWake(transientBackoffMs);
    }
    return summary;
  }

  private clearTimer(): void {
    if (this.retryTimer !== null) { clearTimeout(this.retryTimer); this.retryTimer = null; }
  }

  private armWakeTimer(delayMs: number): void {
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (!this.stopped) void this.drain().catch(() => undefined);
    }, Math.max(0, delayMs));
    (this.retryTimer as { unref?: () => void }).unref?.();
  }

  private scheduleNextWake(overrideDelayMs?: number): void {
    this.clearTimer();
    if (!this.started || this.stopped || this.handlers.size === 0) return;
    if (overrideDelayMs !== undefined) { this.armWakeTimer(overrideDelayMs); return; }
    try {
      const db = this.getDb();
      if (isInUnifiedTx(db)) { this.scheduleMicrotask("wake"); return; }
      const kinds = [...this.handlers.keys()];
      const ph = kinds.map(() => "?").join(", ");
      const nextRow = db.prepare(`SELECT MIN(next_attempt_at) AS next_at FROM outbox_events WHERE status = 'pending' AND kind IN (${ph})`).get(...kinds) as { next_at: number | null } | undefined;
      let nextWakeAt: number | null = nextRow?.next_at ?? null;

      const procRows = db.prepare(`SELECT id, updated_at FROM outbox_events WHERE status = 'processing' AND kind IN (${ph}) ORDER BY updated_at ASC LIMIT 20`).all(...kinds) as Array<{ id: string; updated_at: string }>;
      for (const proc of procRows) {
        if (this.ownProcessingIds.has(proc.id)) continue;
        const updatedMs = Date.parse(proc.updated_at);
        if (!Number.isFinite(updatedMs)) continue;
        const leaseExpiryAt = updatedMs + this.processingLeaseMs;
        if (nextWakeAt === null || leaseExpiryAt < nextWakeAt) nextWakeAt = leaseExpiryAt;
        break;
      }
      if (nextWakeAt !== null) this.armWakeTimer(nextWakeAt - this.now());
    } catch (error) {
      if (isBusyError(error)) this.armWakeTimer(this.baseBackoffMs);
    }
  }
}
