import { createHash } from "node:crypto";
import { chmod, mkdir, open } from "node:fs/promises";
import { join } from "node:path";
import { errorText } from "./deferred-timeline";

interface LockStatement {
  run(...values: (string | number)[]): unknown;
  all(...values: (string | number)[]): unknown[];
}

interface LockDatabase {
  exec(sql: string): void;
  prepare(sql: string): LockStatement;
  close(): void;
}

export type AgentLock =
  | { kind: "held"; sent(): string[]; record(messageId: string): void; release(): void }
  | { kind: "busy" }
  | { kind: "error"; message: string };

const MAX_OPEN_LOCKS = 32;

let sqliteModule: Promise<{ DatabaseSync: new (path: string, options?: { timeout?: number }) => LockDatabase } | null> | null = null;
/** `node:sqlite` when this Node has it (22.13+ without a flag), loaded once. */
const loadSqlite = () => (sqliteModule ??= import("node:sqlite").then(
  (module) => module as unknown as { DatabaseSync: new (path: string, options?: { timeout?: number }) => LockDatabase },
  () => null,
));

/**
 * Cross-plugin per-agent exclusive lock backed by Node 22 `node:sqlite` transactions.
 * Used when coordinating direct sends or fallback (non-AgentQueue) deliveries across plugins on the same host;
 * the OS drops the lock automatically if a process exits unexpectedly.
 */
export class AgentLockPool {
  private readonly locks = new Map<string, LockDatabase>();
  private readonly lockedNames = new Set<string>();
  private warnedNoLock = false;
  private stopped = false;

  constructor(
    private readonly directory: string,
    private readonly receiptMs: number,
    private readonly now: () => number,
    private readonly log: (message: string, detail?: unknown) => void,
    private readonly unusableMessage: () => string,
  ) {}

  stop(): void {
    this.stopped = true;
    for (const name of [...this.locks.keys()]) this.closeLock(name);
  }

  /** The agent's lock, trying again for up to `ms` while another ledger holds it. */
  async lockWithin(agentId: string, ms: number): Promise<AgentLock> {
    const until = Date.now() + ms;
    for (;;) {
      const lock = await this.lockAgent(agentId);
      if (lock.kind !== "busy" || this.stopped || Date.now() >= until) return lock;
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
  }

  async lockAgent(agentId: string): Promise<AgentLock> {
    const hash = createHash("sha256").update(agentId).digest("hex").slice(0, 8);
    const name = `${agentId.replace(/[^\w.-]/g, "_").slice(0, 120)}-${hash}`;
    if (this.stopped || this.lockedNames.has(name)) return { kind: "busy" };
    const sqlite = await loadSqlite();
    if (this.stopped || this.lockedNames.has(name)) return { kind: "busy" };
    if (!sqlite) {
      if (!this.warnedNoLock) this.log("node:sqlite is unavailable; queues of different plugins are not coordinated");
      this.warnedNoLock = true;
      return { kind: "held", sent: () => [], record: () => undefined, release: () => undefined };
    }
    this.lockedNames.add(name);
    let db = this.locks.get(name);
    try {
      if (!db) {
        await mkdir(this.directory, { recursive: true, mode: 0o700 });
        await chmod(this.directory, 0o700).catch(() => undefined);
        // SQLite creates the file under the process umask (its journal takes the file's mode): make it private first.
        const path = join(this.directory, `${name}.lock.db`);
        await (await open(path, "a", 0o600)).close();
        await chmod(path, 0o600).catch(() => undefined);
        if (this.stopped) {
          this.lockedNames.delete(name);
          return { kind: "busy" };
        }
        db = new sqlite.DatabaseSync(path, { timeout: 0 });
        this.locks.set(name, db);
        this.trimLocks(name);
      }
      db.exec("BEGIN EXCLUSIVE");
      // The lock file also records message ids sent by any plugin's queue to this agent so sibling queues recognize them.
      db.exec("CREATE TABLE IF NOT EXISTS sent (message_id TEXT PRIMARY KEY, recorded_at INTEGER NOT NULL)");
      db.prepare("DELETE FROM sent WHERE recorded_at < ?").run(this.now() - this.receiptMs);
    } catch (error) {
      this.lockedNames.delete(name);
      if (db) {
        try { db.exec("ROLLBACK"); } catch { /* no transaction was open */ }
      }
      if (/locked|busy/i.test(errorText(error))) return { kind: "busy" };
      if (db) this.closeLock(name);
      this.log("delivery lock unavailable; the message waits", error);
      return { kind: "error", message: errorText(error) || this.unusableMessage() };
    }
    const held = db;
    let released = false;
    return {
      kind: "held",
      sent: () => (held.prepare("SELECT message_id FROM sent").all() as { message_id: string }[]).map((row) => row.message_id),
      record: (messageId) => void held.prepare("INSERT OR IGNORE INTO sent (message_id, recorded_at) VALUES (?, ?)").run(messageId, this.now()),
      release: () => {
        if (released) return;
        released = true;
        this.lockedNames.delete(name);
        try {
          held.exec("COMMIT");
        } catch {
          try { held.exec("ROLLBACK"); } catch { /* already gone with the connection */ }
        }
      },
    };
  }

  private trimLocks(keep: string): void {
    for (const name of this.locks.keys()) {
      if (this.locks.size <= MAX_OPEN_LOCKS) return;
      if (name !== keep && !this.lockedNames.has(name)) this.closeLock(name);
    }
  }

  private closeLock(name: string): void {
    const db = this.locks.get(name);
    this.locks.delete(name);
    this.lockedNames.delete(name);
    try { db?.close(); } catch { /* closing drops any lock it held */ }
  }
}
