import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import PQueue from "p-queue";
import { pluginDataRoot } from "./store";
import { isInUnifiedTx, openUnifiedDb, withUnifiedTx } from "./unified-db";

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

export type OutboxHandler<T = unknown> = (
  payload: T,
  event: OutboxEventRecord<T>,
) => Promise<void> | void;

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
  private readonly maxAttempts: number;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly now: () => number;
  private readonly onError?: (error: unknown, event: OutboxEventRecord) => void;
  private readonly handlers = new Map<string, OutboxHandler<any>>();
  private readonly queue = new PQueue({ concurrency: 1 });
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private drainScheduled = false;
  private wakeScheduled = false;
  private started = false;
  private stopped = false;

  constructor(options: TransactionalOutboxOptions = {}) {
    this.explicitDb = options.db ?? null;
    this.rootDir = options.rootDir ?? pluginDataRoot(options.env);
    this.maxAttempts = Math.max(1, options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS);
    this.baseBackoffMs = Math.max(1, options.baseBackoffMs ?? DEFAULT_BASE_BACKOFF_MS);
    this.maxBackoffMs = Math.max(this.baseBackoffMs, options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS);
    this.now = options.now ?? Date.now;
    this.onError = options.onError;
  }

  private getDb(override?: DatabaseSync): DatabaseSync {
    return override ?? this.explicitDb ?? openUnifiedDb(this.rootDir);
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
   * Deduplicates against any active (`pending` or `processing`) event sharing `(kind, dedupeKey)`.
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
             WHERE kind = ? AND dedupe_key = ? AND status IN ('pending', 'processing')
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
      if (delayMs === 0) {
        this.scheduleImmediateDrain();
      } else if (options.db || isInUnifiedTx(db)) {
        this.scheduleDeferredWake();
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

  /** Starts background event-driven draining and resets any crashed `processing` events to `pending`. */
  start(): void {
    if (this.started && !this.stopped) return;
    this.stopped = false;
    this.started = true;
    const db = this.getDb();
    const nowIso = new Date(this.now()).toISOString();
    withUnifiedTx(db, () => {
      db.prepare(
        `UPDATE outbox_events
         SET status = 'pending', updated_at = ?
         WHERE status = 'processing'`,
      ).run(nowIso);
    });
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

    const db = this.getDb();
    if (isInUnifiedTx(db)) {
      if (this.started && !this.stopped) this.scheduleImmediateDrain();
      return summary;
    }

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

        try {
          await handler(event.payload, event);
          const doneIso = new Date(this.now()).toISOString();
          withUnifiedTx(db, () => {
            db.prepare(
              `UPDATE outbox_events
               SET status = 'completed', last_error = NULL, updated_at = ?
               WHERE id = ?`,
            ).run(doneIso, event.id);
          });
          summary.succeeded += 1;
        } catch (error) {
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
            summary.retried += 1;
          }
        }
      }
    }

    if (this.started && !this.stopped) {
      this.scheduleNextWake();
    }
    return summary;
  }

  private clearTimer(): void {
    if (this.retryTimer !== null) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }

  private scheduleNextWake(): void {
    this.clearTimer();
    if (!this.started || this.stopped || this.handlers.size === 0) return;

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

    if (nextRow?.next_at === null || nextRow?.next_at === undefined) return;
    const delayMs = Math.max(0, nextRow.next_at - this.now());
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (this.stopped) return;
      void this.drain().catch(() => undefined);
    }, delayMs);
    (this.retryTimer as { unref?: () => void }).unref?.();
  }
}
