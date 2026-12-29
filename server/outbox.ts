import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import PQueue from "p-queue";
import { pluginDataRoot } from "./store";
import { isBusyError } from "./store/schema";
import { isInUnifiedTx, openUnifiedDb, registerAfterCommit, withUnifiedTx } from "./unified-db";

export type OutboxEventStatus = "pending" | "processing" | "completed" | "failed";

export interface OutboxEventRecord<T = unknown> {
  id: string;
  kind: string;
  dedupeKey: string | null;
  payload: T;
  status: OutboxEventStatus;
  attempts: number;
  lastError: string | null;
  nextAttemptAt: number;
  createdAt: string;
  updatedAt: string;
}

export interface OutboxDeferResult {
  deferMs: number;
  reason?: string;
}

/**
 * Signals that an outbox handler cannot execute yet (e.g. host not ready after cold start)
 * and should be postponed without consuming retry attempts or triggering `onError`.
 */
export class OutboxDeferError extends Error {
  readonly deferMs: number;
  constructor(deferMs: number, message = "Outbox event deferred") {
    super(message);
    this.name = "OutboxDeferError";
    this.deferMs = Math.max(1, Math.floor(deferMs));
  }
}

export type OutboxHandler<T = unknown> = (
  payload: T,
  event: OutboxEventRecord<T>,
) => Promise<void | OutboxDeferResult> | void | OutboxDeferResult;

export interface EnqueueOutboxOptions {
  dedupeKey?: string | null;
  delayMs?: number;
  /** Optional DB handle when enqueuing inside an outer caller SQLite transaction. */
  db?: DatabaseSync;
}

export interface EnqueueOutboxResult {
  id: string;
  enqueued: boolean;
  deduplicated: boolean;
}

export interface OutboxDrainResult {
  processed: number;
  succeeded: number;
  retried: number;
  failed: number;
  deferred?: number;
}

export interface TransactionalOutboxOptions {
  db?: DatabaseSync;
  rootDir?: string;
  env?: Record<string, string | undefined>;
  /** Maximum delivery attempts before marking an event `failed` (default 3). */
  maxAttempts?: number;
  /** Base exponential backoff delay in ms (default 500ms: 500 -> 1000 -> failed). */
  baseBackoffMs?: number;
  /** Upper bound for retry backoff delay in ms (default 30s). */
  maxBackoffMs?: number;
  /** Retention window for terminal (`completed`/`failed`) rows during GC (default 24h). */
  pruneMaxAgeMs?: number;
  /** Maximum number of newest terminal (`completed`/`failed`) rows kept during GC (default 200). */
  pruneMaxKeep?: number;
  /** Stale lease threshold in ms before a stuck `processing` row is reclaimed back to `pending` (default 60s). */
  processingLeaseMs?: number;
  now?: () => number;
  onError?: (error: unknown, event: OutboxEventRecord) => void;
}

interface OutboxRow {
  id: string;
  kind: string;
  dedupe_key: string | null;
  payload_json: string;
  status: OutboxEventStatus;
  attempts: number;
  last_error: string | null;
  next_attempt_at: number;
  created_at: string;
  updated_at: string;
}

const DEFAULT_MAX_ATTEMPTS = 3;
const DEFAULT_BASE_BACKOFF_MS = 500;
const DEFAULT_MAX_BACKOFF_MS = 30_000;
const DEFAULT_PRUNE_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const DEFAULT_PRUNE_MAX_KEEP = 200;
const DEFAULT_PROCESSING_LEASE_MS = 60_000;
const DRAIN_BATCH_LIMIT = 50;

function rowToRecord<T = unknown>(row: OutboxRow): OutboxEventRecord<T> {
  let payload: T;
  try {
    payload = JSON.parse(row.payload_json) as T;
  } catch {
    payload = null as T;
  }
  return {
    id: row.id,
    kind: row.kind,
    dedupeKey: row.dedupe_key,
    payload,
    status: row.status,
    attempts: row.attempts,
    lastError: row.last_error,
    nextAttemptAt: row.next_attempt_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message.slice(0, 500);
  return String(error ?? "Unknown outbox error").slice(0, 500);
}

/**
 * SQLite-backed Transactional Outbox with `p-queue` (`concurrency: 1`) serial draining,
 * dedupe-key idempotency, exponential backoff retries (capped at `maxAttempts`), and
 * timer-hygienic graceful shutdown.
 */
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
    this.maxAttempts = Math.max(1, options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS);
    this.baseBackoffMs = Math.max(1, options.baseBackoffMs ?? DEFAULT_BASE_BACKOFF_MS);
    this.maxBackoffMs = Math.max(this.baseBackoffMs, options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS);
    this.pruneMaxAgeMs = Math.max(0, options.pruneMaxAgeMs ?? DEFAULT_PRUNE_MAX_AGE_MS);
    this.pruneMaxKeep = Math.max(0, options.pruneMaxKeep ?? DEFAULT_PRUNE_MAX_KEEP);
    this.processingLeaseMs = Math.max(1_000, options.processingLeaseMs ?? DEFAULT_PROCESSING_LEASE_MS);
    this.now = options.now ?? Date.now;
    this.onError = options.onError;
  }

  private getDb(override?: DatabaseSync): DatabaseSync {
    return override ?? this.explicitDb ?? openUnifiedDb(this.rootDir, this.env);
  }

  /** Registers an async event handler for `kind`; returns an unsubscribe callback. */
  registerHandler<T = unknown>(kind: string, fn: OutboxHandler<T>): () => void {
    const key = kind.trim();
    if (!key) throw new Error("Outbox handler kind must be non-empty");
    this.handlers.set(key, fn);
    if (this.started && !this.stopped) {
      this.scheduleNextWake();
    }
    return () => {
      if (this.handlers.get(key) === fn) {
        this.handlers.delete(key);
      }
    };
  }

  /**
   * Atomically enqueues an outbox event (safe to invoke inside an outer `withUnifiedTx`).
   * Deduplicates against any queued `pending` event sharing `(kind, dedupeKey)` so an event
   * currently in `processing` never swallows a newer concurrent state update.
   */
  enqueue<T = unknown>(
    kind: string,
    payload: T,
    options: EnqueueOutboxOptions = {},
  ): EnqueueOutboxResult {
    const cleanKind = kind.trim();
    if (!cleanKind) throw new Error("Outbox event kind must be non-empty");
    const dedupeKey = options.dedupeKey?.trim() || null;
    const db = this.getDb(options.db);
    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();
    const delayMs = Math.max(0, options.delayMs ?? 0);
    const nextAttemptAt = nowMs + delayMs;

    const result = withUnifiedTx(db, (): EnqueueOutboxResult => {
      if (dedupeKey) {
        const existing = db
          .prepare(
            `SELECT id FROM outbox_events
             WHERE kind = ? AND dedupe_key = ? AND status = 'pending'
             LIMIT 1`,
          )
          .get(cleanKind, dedupeKey) as { id: string } | undefined;
        if (existing) {
          return { id: existing.id, enqueued: false, deduplicated: true };
        }
      }
      const id = randomUUID();
      db.prepare(
        `INSERT INTO outbox_events
           (id, kind, dedupe_key, payload_json, status, attempts, last_error, next_attempt_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'pending', 0, NULL, ?, ?, ?)`,
      ).run(id, cleanKind, dedupeKey, JSON.stringify(payload), nextAttemptAt, nowIso, nowIso);
      return { id, enqueued: true, deduplicated: false };
    });

    if (result.enqueued && this.started && !this.stopped && this.handlers.has(cleanKind)) {
      if (options.db || isInUnifiedTx(db)) {
        registerAfterCommit(db, () => {
          if (!this.started || this.stopped || !this.handlers.has(cleanKind)) return;
          if (delayMs === 0) {
            this.scheduleImmediateDrain();
          } else {
            this.scheduleNextWake();
          }
        });
      } else if (delayMs === 0) {
        this.scheduleImmediateDrain();
      } else {
        this.scheduleNextWake();
      }
    }

    return result;
  }

  private scheduleImmediateDrain(): void {
    if (this.drainScheduled) return;
    this.drainScheduled = true;
    queueMicrotask(() => {
      this.drainScheduled = false;
      if (!this.started || this.stopped) return;
      void this.drain().catch(() => undefined);
    });
  }

  private scheduleDeferredWake(): void {
    if (this.wakeScheduled) return;
    this.wakeScheduled = true;
    queueMicrotask(() => {
      this.wakeScheduled = false;
      if (!this.started || this.stopped) return;
      this.scheduleNextWake();
    });
  }

  /**
   * Reclaims stale `processing` rows whose lease expired (`updated_at < now - processingLeaseMs`),
   * plus any leftover rows claimed earlier by this process instance, avoiding hijacking fresh
   * in-flight rows owned by sibling processes.
   */
  private reclaimStaleProcessing(db: DatabaseSync, includeOwnClaimed = false): number {
    if (isInUnifiedTx(db)) return 0;
    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();
    const cutoffIso = new Date(nowMs - this.processingLeaseMs).toISOString();
    return withUnifiedTx(db, () => {
      let reclaimed = 0;
      const staleRows = db
        .prepare(
          `SELECT id FROM outbox_events
           WHERE status = 'processing' AND updated_at < ?`,
        )
        .all(cutoffIso) as Array<{ id: string }>;
      const resetStmt = db.prepare(
        `UPDATE outbox_events
         SET status = 'pending', updated_at = ?
         WHERE id = ? AND status = 'processing'`,
      );
      for (const row of staleRows) {
        if (this.ownProcessingIds.has(row.id)) continue;
        reclaimed += Number(resetStmt.run(nowIso, row.id).changes ?? 0);
        this.ownClaimedIds.delete(row.id);
      }
      if (includeOwnClaimed && this.ownClaimedIds.size > 0) {
        for (const id of [...this.ownClaimedIds]) {
          if (this.ownProcessingIds.has(id)) continue;
          reclaimed += Number(resetStmt.run(nowIso, id).changes ?? 0);
          this.ownClaimedIds.delete(id);
        }
      }
      return reclaimed;
    });
  }

  /** Starts background event-driven draining and reclaims only stale (> lease) or current-process leftover `processing` events. */
  start(): void {
    if (this.started && !this.stopped) return;
    this.stopped = false;
    this.started = true;
    try {
      const db = this.getDb();
      this.reclaimStaleProcessing(db, true);
    } catch (error) {
      if (!isBusyError(error)) throw error;
      this.scheduleNextWake(this.baseBackoffMs);
      return;
    }
    this.scheduleNextWake();
  }

  /** Gracefully stops the worker: clears all timers immediately and waits for any active handler to settle. */
  async stop(): Promise<void> {
    this.stopped = true;
    this.started = false;
    this.clearTimer();
    await this.queue.onIdle();
  }

  /** Returns true when a retry wake timer is currently armed (useful for shutdown hygiene assertions). */
  hasPendingTimer(): boolean {
    return this.retryTimer !== null;
  }

  /**
   * Immediately pulls forward deferred/scheduled pending events (optionally scoped to `kind`)
   * so they become due now, and triggers an immediate asynchronous drain when running.
   */
  wakeNow(kind?: string): void {
    if (this.stopped) return;
    const db = this.getDb();
    if (isInUnifiedTx(db)) {
      this.scheduleDeferredWake();
      return;
    }
    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();
    const cleanKind = kind?.trim() || null;
    withUnifiedTx(db, () => {
      if (cleanKind) {
        db.prepare(
          `UPDATE outbox_events
           SET next_attempt_at = ?, updated_at = ?
           WHERE status = 'pending' AND kind = ? AND next_attempt_at > ?`,
        ).run(nowMs, nowIso, cleanKind, nowMs);
      } else {
        db.prepare(
          `UPDATE outbox_events
           SET next_attempt_at = ?, updated_at = ?
           WHERE status = 'pending' AND next_attempt_at > ?`,
        ).run(nowMs, nowIso, nowMs);
      }
    });
    if (this.started && !this.stopped && (!cleanKind || this.handlers.has(cleanKind))) {
      this.clearTimer();
      this.scheduleImmediateDrain();
    }
  }

  /**
   * Prunes terminal (`completed` / `failed`) rows older than `maxAgeMs` or beyond the newest
   * `maxKeep` terminal rows, preventing `outbox_events` from growing without bound.
   */
  pruneCompleted(
    maxAgeMs = this.pruneMaxAgeMs,
    maxKeep = this.pruneMaxKeep,
  ): number {
    const db = this.getDb();
    if (isInUnifiedTx(db)) return 0;
    const safeMaxAgeMs = Math.max(0, Math.floor(maxAgeMs));
    const safeMaxKeep = Math.max(0, Math.floor(maxKeep));
    const cutoffIso = new Date(this.now() - safeMaxAgeMs).toISOString();

    return withUnifiedTx(db, () => {
      let deleted = 0;
      const ageRes = db
        .prepare(
          `DELETE FROM outbox_events
           WHERE status IN ('completed', 'failed') AND updated_at < ?`,
        )
        .run(cutoffIso);
      deleted += Number(ageRes.changes ?? 0);

      const countRow = db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM outbox_events
           WHERE status IN ('completed', 'failed')`,
        )
        .get() as { cnt?: number } | undefined;
      if (Number(countRow?.cnt ?? 0) > safeMaxKeep) {
        const overflowRes = db
          .prepare(
            `DELETE FROM outbox_events
             WHERE id IN (
               SELECT id FROM outbox_events
               WHERE status IN ('completed', 'failed')
               ORDER BY updated_at DESC, created_at DESC, rowid DESC
               LIMIT -1 OFFSET ?
             )`,
          )
          .run(safeMaxKeep);
        deleted += Number(overflowRes.changes ?? 0);
      }
      return deleted;
    });
  }

  /** Drains all currently due pending events serially via `p-queue` (`concurrency: 1`). */
  drain(): Promise<OutboxDrainResult> {
    if (this.stopped) {
      return Promise.resolve({ processed: 0, succeeded: 0, retried: 0, failed: 0 });
    }
    return this.queue.add(() => this.drainSerial());
  }

  getEvent<T = unknown>(id: string): OutboxEventRecord<T> | null {
    const row = this.getDb()
      .prepare("SELECT * FROM outbox_events WHERE id = ?")
      .get(id) as OutboxRow | undefined;
    return row ? rowToRecord<T>(row) : null;
  }

  listEvents(filter: { status?: OutboxEventStatus; kind?: string; limit?: number } = {}): OutboxEventRecord[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (filter.status) {
      clauses.push("status = ?");
      params.push(filter.status);
    }
    if (filter.kind) {
      clauses.push("kind = ?");
      params.push(filter.kind);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const limit = Math.max(1, Math.min(500, filter.limit ?? 100));
    params.push(limit);
    const rows = this.getDb()
      .prepare(`SELECT * FROM outbox_events ${where} ORDER BY created_at ASC, id ASC LIMIT ?`)
      .all(...params) as unknown as OutboxRow[];
    return rows.map(row => rowToRecord(row));
  }

  private async drainSerial(): Promise<OutboxDrainResult> {
    const summary: OutboxDrainResult = { processed: 0, succeeded: 0, retried: 0, failed: 0 };
    if (this.stopped || this.handlers.size === 0) return summary;

    let transientBackoffMs: number | undefined;
    try {
      const db = this.getDb();
      if (isInUnifiedTx(db)) {
        if (this.started && !this.stopped) this.scheduleImmediateDrain();
        return summary;
      }

      // Auto-reclaim stale `processing` rows whose lease expired (> 60s default) so crashed workers never strand events.
      this.reclaimStaleProcessing(db, false);

      for (;;) {
        if (this.stopped || this.handlers.size === 0) break;
        const kinds = [...this.handlers.keys()];
        const placeholders = kinds.map(() => "?").join(", ");
        const nowMs = this.now();
        const dueRows = db
          .prepare(
            `SELECT * FROM outbox_events
             WHERE status = 'pending' AND next_attempt_at <= ? AND kind IN (${placeholders})
             ORDER BY next_attempt_at ASC, created_at ASC
             LIMIT ?`,
          )
          .all(nowMs, ...kinds, DRAIN_BATCH_LIMIT) as unknown as OutboxRow[];

        if (dueRows.length === 0) break;

        for (const row of dueRows) {
          if (this.stopped) break;
          const handler = this.handlers.get(row.kind);
          if (!handler) continue;

          const claimedAtIso = new Date(this.now()).toISOString();
          const claimed = withUnifiedTx(db, () => {
            const res = db
              .prepare(
                `UPDATE outbox_events
                 SET status = 'processing', updated_at = ?
                 WHERE id = ? AND status = 'pending'`,
              )
              .run(claimedAtIso, row.id);
            return Number(res.changes ?? 0) > 0;
          });
          if (!claimed) continue;

          const event = rowToRecord({ ...row, status: "processing", updated_at: claimedAtIso });
          summary.processed += 1;
          this.ownProcessingIds.add(event.id);
          this.ownClaimedIds.add(event.id);

          try {
            const outcome = await handler(event.payload, event);
            if (
              outcome
              && typeof outcome === "object"
              && typeof outcome.deferMs === "number"
              && Number.isFinite(outcome.deferMs)
              && outcome.deferMs > 0
            ) {
              const deferNowMs = this.now();
              const deferNowIso = new Date(deferNowMs).toISOString();
              const nextAttemptAt = deferNowMs + Math.max(1, Math.floor(outcome.deferMs));
              withUnifiedTx(db, () => {
                db.prepare(
                  `UPDATE outbox_events
                   SET status = 'pending', next_attempt_at = ?, updated_at = ?
                   WHERE id = ?`,
                ).run(nextAttemptAt, deferNowIso, event.id);
              });
              this.ownClaimedIds.delete(event.id);
              summary.deferred = (summary.deferred ?? 0) + 1;
              continue;
            }
            const doneIso = new Date(this.now()).toISOString();
            withUnifiedTx(db, () => {
              db.prepare(
                `UPDATE outbox_events
                 SET status = 'completed', last_error = NULL, updated_at = ?
                 WHERE id = ?`,
              ).run(doneIso, event.id);
            });
            this.ownClaimedIds.delete(event.id);
            summary.succeeded += 1;
          } catch (error) {
            if (isBusyError(error)) {
              throw error;
            }
            if (error instanceof OutboxDeferError) {
              const deferNowMs = this.now();
              const deferNowIso = new Date(deferNowMs).toISOString();
              const nextAttemptAt = deferNowMs + error.deferMs;
              withUnifiedTx(db, () => {
                db.prepare(
                  `UPDATE outbox_events
                   SET status = 'pending', next_attempt_at = ?, updated_at = ?
                   WHERE id = ?`,
                ).run(nextAttemptAt, deferNowIso, event.id);
              });
              this.ownClaimedIds.delete(event.id);
              summary.deferred = (summary.deferred ?? 0) + 1;
              continue;
            }
            const nextAttempts = event.attempts + 1;
            const errMsg = errorMessage(error);
            const failNowMs = this.now();
            const failNowIso = new Date(failNowMs).toISOString();
            this.onError?.(error, { ...event, attempts: nextAttempts, lastError: errMsg });

            if (nextAttempts >= this.maxAttempts) {
              withUnifiedTx(db, () => {
                db.prepare(
                  `UPDATE outbox_events
                   SET status = 'failed', attempts = ?, last_error = ?, updated_at = ?
                   WHERE id = ?`,
                ).run(nextAttempts, errMsg, failNowIso, event.id);
              });
              this.ownClaimedIds.delete(event.id);
              summary.failed += 1;
            } else {
              const backoffMs = Math.min(
                this.maxBackoffMs,
                this.baseBackoffMs * (2 ** (nextAttempts - 1)),
              );
              const nextAttemptAt = failNowMs + backoffMs;
              withUnifiedTx(db, () => {
                db.prepare(
                  `UPDATE outbox_events
                   SET status = 'pending', attempts = ?, last_error = ?, next_attempt_at = ?, updated_at = ?
                   WHERE id = ?`,
                ).run(nextAttempts, errMsg, nextAttemptAt, failNowIso, event.id);
              });
              this.ownClaimedIds.delete(event.id);
              summary.retried += 1;
            }
          } finally {
            this.ownProcessingIds.delete(event.id);
          }
        }
      }

      if (summary.succeeded > 0 || summary.failed > 0) {
        this.pruneCompleted();
      }
    } catch (error) {
      if (isBusyError(error)) {
        transientBackoffMs = this.baseBackoffMs;
      } else {
        transientBackoffMs = this.baseBackoffMs;
        throw error;
      }
    } finally {
      if (this.started && !this.stopped) {
        this.scheduleNextWake(transientBackoffMs);
      }
    }

    return summary;
  }

  private clearTimer(): void {
    if (this.retryTimer !== null) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }

  private armWakeTimer(delayMs: number): void {
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (this.stopped) return;
      void this.drain().catch(() => undefined);
    }, Math.max(0, delayMs));
    (this.retryTimer as { unref?: () => void }).unref?.();
  }

  private scheduleNextWake(overrideDelayMs?: number): void {
    this.clearTimer();
    if (!this.started || this.stopped || this.handlers.size === 0) return;

    if (overrideDelayMs !== undefined) {
      this.armWakeTimer(overrideDelayMs);
      return;
    }

    try {
      const db = this.getDb();
      if (isInUnifiedTx(db)) {
        this.scheduleDeferredWake();
        return;
      }

      const kinds = [...this.handlers.keys()];
      const placeholders = kinds.map(() => "?").join(", ");
      const nextRow = db
        .prepare(
          `SELECT MIN(next_attempt_at) AS next_at
           FROM outbox_events
           WHERE status = 'pending' AND kind IN (${placeholders})`,
        )
        .get(...kinds) as { next_at: number | null } | undefined;

      let nextWakeAt: number | null =
        nextRow?.next_at !== null && nextRow?.next_at !== undefined ? nextRow.next_at : null;

      // Also watch orphan `processing` rows so lease expiry wakes up cleanly even with zero new pending events.
      const procRows = db
        .prepare(
          `SELECT id, updated_at
           FROM outbox_events
           WHERE status = 'processing' AND kind IN (${placeholders})
           ORDER BY updated_at ASC
           LIMIT 20`,
        )
        .all(...kinds) as Array<{ id: string; updated_at: string }>;
      for (const proc of procRows) {
        if (this.ownProcessingIds.has(proc.id)) continue;
        const updatedMs = Date.parse(proc.updated_at);
        if (!Number.isFinite(updatedMs)) continue;
        const leaseExpiryAt = updatedMs + this.processingLeaseMs;
        if (nextWakeAt === null || leaseExpiryAt < nextWakeAt) {
          nextWakeAt = leaseExpiryAt;
        }
        break;
      }

      if (nextWakeAt === null) return;
      const delayMs = Math.max(0, nextWakeAt - this.now());
      this.armWakeTimer(delayMs);
    } catch (error) {
      if (isBusyError(error)) {
        this.armWakeTimer(this.baseBackoffMs);
      }
    }
  }
}
