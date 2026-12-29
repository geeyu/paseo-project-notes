import { existsSync } from "node:fs";
import { basename, dirname } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { contentKey, messageIdKey, type Consent } from "../shared/send-plan";
import {
  enqueueUnifiedDbWrite,
  openUnifiedDb,
  unifiedDbPath,
  withUnifiedTx,
} from "./unified-db";

export type DeferredState = "queued" | "held" | "sending" | "sent" | "maybe-sent" | "canceled" | "discarded" | "expired";

/** What the client shows for one message (the shared `DeferredViewSchema` in deferred-rpc.ts). */
export interface DeferredView {
  messageId: string;
  agentId: string;
  /** What makes two messages the same request: one per agent and key is on its way at a time. */
  key: string;
  /** Where it came from, for people ("技能 /review"); may be empty. */
  source: string;
  preview: string;
  createdAt: number;
  /** When it reached its current state. */
  at: number;
  state: DeferredState;
  note: string;
  /** A scheduled message's time (UTC ms): not delivered before it. Only on messages queued with one. */
  notBefore?: number;
}

/** The parts of a Paseo agent snapshot (`refresh()`) this reads. */
export interface DeferredAgentSnapshot {
  provider?: string;
  status: string;
  archivedAt?: string | null;
  activeTurn?: unknown;
  pendingPermissions?: readonly unknown[] | null;
  lastUserMessageAt?: string | null;
  requiresAttention?: boolean;
  attentionReason?: string | null;
  capabilities?: Readonly<Record<string, boolean | undefined>> | null;
}

/** Minimal slice of Paseo 0.22 `PaseoAgentQueueHandle` used by the native AgentQueue adapter. */
export interface DeferredAgentQueueHandle {
  list(options?: { requestId?: string; timeout?: number }): Promise<{
    held: boolean;
    items: ReadonlyArray<{ id: string }>;
  }>;
  withdraw(messageId: string, options?: { requestId?: string; timeout?: number }): Promise<
    | { withdrawn: true; item?: { id: string } }
    | { withdrawn: false; reason: "not_found" | "already_dispatching" }
  >;
  promote?: (
    messageId: string,
    activeTurnBehavior: "steer" | "interrupt",
    options?: { requestId?: string; timeout?: number },
  ) => Promise<
    | { promoted: true; dispatchedIds?: string[] }
    | { promoted: false; reason: "not_found" | "already_dispatching" }
  >;
  subscribe?: (
    listener: (state: { held: boolean; items: ReadonlyArray<{ id: string }> }) => void,
    options?: { onError?: (error: unknown) => void },
  ) => () => void;
}

/**
 * The parts of the plugin's `paseo` API this uses. `refresh()` reads the record without loading the agent; the
 * timeline is read only when the conversation changed since a message was queued, or for a send whose outcome is
 * unknown while its agent is loaded. On Paseo 0.22+, `queue` delegates plain turn-end queueing to the daemon natively.
 */
export interface DeferredPaseo {
  agents: {
    ref(id: string): {
      refresh(): Promise<{ agent: DeferredAgentSnapshot } | null>;
      send(text: string, options: { activeTurnBehavior: "steer" | "interrupt" | "queue"; messageId: string }): Promise<void>;
      timeline: {
        refetch(options: { direction: "tail" | "before"; cursor?: { epoch: string; seq: number }; limit: number; projection: "projected" }): Promise<unknown>;
      };
      queue?: DeferredAgentQueueHandle;
    };
  };
  config?: {
    get?: () => Promise<{ config?: unknown }>;
  };
}

/** What the daemon lets steer (`readSendCapabilities()` in steerable-providers.ts), for planning a send now. */
export interface SendCapabilitiesLike {
  steerable?: readonly string[];
  slashSteerable?: readonly string[];
  bases?: Readonly<Record<string, string>>;
}

/** A plugin's own condition for one message: a few named short values its `guard` check reads. */
export type DeferredGuard = Readonly<Record<string, string | null>>;

export interface DeferredSendOptions {
  /** Logical ledger location (used to derive SQLite root & `ledger_key`), e.g. `$PASEO_HOME/plugin-data/<plugin id>/deferred-send.json`. */
  file: string;
  /** Per-agent locks shared by every plugin's ledger; defaults to `.deferred-send-locks` beside the plugin folders. */
  lockDirectory?: string;
  /** The daemon's send capabilities; without them custom provider ids are planned cautiously. */
  capabilities?: (paseo?: DeferredPaseo | null) => Promise<SendCapabilitiesLike> | SendCapabilitiesLike;
  pollMs?: number;
  /** How long `enqueue()` / `resume()` wait for a send they start before answering (default 5 s, under the RPC limit). */
  answerWaitMs?: number;
  /** How long `send()` waits for its message to go out before answering "sending" (default 20 s, under the RPC limit). */
  sendWaitMs?: number;
  /** The most any call answering an RPC takes (default 24 s; Paseo's plugin RPC limit is 30 s). */
  rpcBudgetMs?: number;
  now?: () => number;
  log?: (message: string, detail?: unknown) => void;
  /**
   * The plugin's own condition for a message sent or queued with a `guard`: asked under the agent's lock with the agent just
   * read, right before a send now goes out, when a message is queued, and before each delivery of a queued one.
   */
  guard?: (input: { agentId: string; guard: DeferredGuard; agent: DeferredAgentSnapshot }) => Promise<string | null> | string | null;
}

export interface DeferredSendInput {
  agentId: string;
  text: string;
  messageId: string;
  source?: string;
  /** What makes two messages the same (`contentKey(...)`); defaults to the key of a `<uuid>~<key>` id, else the text. */
  key?: string;
  /** Names the message in a confirmation: "消息", "命令", "回答". */
  what?: string;
  /** What the user agreed to: `consentFor(plan, pendingIds)` of the confirmation they saw; none when none was shown. */
  consent?: Partial<Consent> | null;
  /** Messages answering one question: once one is on its way or went out, the others answer with it ("existing"). */
  group?: string | null;
  /** The plugin's own condition, checked by its `guard` right before the message goes out. */
  guard?: DeferredGuard | null;
  /** Queueing only: not before this time (UTC ms, at most `MAX_SCHEDULE_MS` ahead); a time already past queues it as usual. */
  notBefore?: number | null;
}

export type DeferredSendResult =
  | { status: "sent" | "sending" | "held" | "existing"; view: DeferredView }
  | { status: "confirm"; plan: { label: string; note: string; confirm: string }; consent: Consent }
  | { status: "busy" | "gone" | "refused"; message: string };

export interface DeferredMessage {
  messageId: string;
  agentId: string;
  key: string;
  source: string;
  text: string;
  createdAt: number;
  /** The agent's `lastUserMessageAt` when queued, when the user last said to send it, or after this queue's own send. */
  baseline: string | null;
  /** Why it waits for the user; null while queued or sending. */
  held: string | null;
  heldAt: number | null;
  attempts: number;
  nextAt: number;
  /** Claimed for a send: a retry after a lost reply skips the baseline check (the id dedupes it). */
  sendingAt: number | null;
  /** Sent now by `send()`, not queued: it never waits for the turn to end. */
  direct: boolean;
  /** The options it goes out with; a retry under the same id must repeat them for the daemon to dedupe it. */
  behavior: "steer" | "interrupt";
  /** Why a held message is held after a send: its outcome is unknown, or the send failed. */
  outcome: "unknown" | "failed" | null;
  /** The id it goes out with: `messageId`, or a new one once the user resends a message that never arrived. */
  sendId: string;
  /** Ids of its earlier sends, looked for in the timeline too. */
  priorIds: string[];
  /** When it was first and last handed to the daemon; null before that. */
  firstAttemptAt: number | null;
  lastAttemptAt: number | null;
  /** The question it answers (`DeferredSendInput.group`); null for none. */
  group: string | null;
  /** The plugin's own condition (`DeferredSendInput.guard`); null for none. */
  guard: Record<string, string | null> | null;
  /** Scheduled (`DeferredSendInput.notBefore`): not delivered before this time; absent on every other message. */
  notBefore?: number;
  /** True when delegated to Paseo 0.22 native `AgentQueue` (`activeTurnBehavior: "queue"`). Absent on plugin-queued messages. */
  hostQueued?: boolean;
}

export interface DeferredReceipt {
  messageId: string;
  agentId: string;
  key: string;
  /** Its message's group: one that went out, or may have, answers the question for every other message of the group. */
  group: string | null;
  source: string;
  preview: string;
  createdAt: number;
  state: Exclude<DeferredState, "queued" | "held" | "sending">;
  at: number;
  note: string;
}

/** A message id this queue sent to the agent: a user message carrying it is the queue's own, not someone else's. */
export interface OwnSend {
  agentId: string;
  messageId: string;
  /** When it was recorded, for pruning. */
  recordedAt: number;
}

export interface DeferredStore {
  version: 1;
  messages: DeferredMessage[];
  receipts: DeferredReceipt[];
  sends: OwnSend[];
}

export const DAY = 24 * 3_600_000;
export const RECEIPT_MS = 7 * DAY;
export const MAX_DEFERRED_TEXT = 200_000;
export const MAX_KEY = 120;
export const MAX_PRIOR_IDS = 5;
const MAX_RECEIPTS = 500;
const MAX_FILE_BYTES = 4 * 1024 * 1024;
const MAX_GUARD = 8;

const empty = (): DeferredStore => ({ version: 1, messages: [], receipts: [], sends: [] });

export const keyOf = (messageId: string, text: string, key?: string | null) =>
  (key?.trim() || messageIdKey(messageId) || contentKey(["text", text])).slice(0, MAX_KEY);

export const groupOf = (group?: string | null) => group?.trim().slice(0, MAX_KEY) || null;

/** A guard as given or stored: up to eight named short values. Anything else in it is left out, never the guard itself. */
export function guardOf(value: unknown): Record<string, string | null> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const guard: Record<string, string | null> = {};
  for (const [name, item] of Object.entries(value as Record<string, unknown>).slice(0, MAX_GUARD)) {
    if (typeof item === "string" || item === null) guard[name.slice(0, 40)] = typeof item === "string" ? item.slice(0, 200) : null;
  }
  return guard;
}

function isMessage(value: unknown): value is DeferredMessage {
  const entry = value as Partial<DeferredMessage> | null;
  return !!entry && typeof entry.messageId === "string" && typeof entry.agentId === "string" && typeof entry.text === "string" && typeof entry.createdAt === "number";
}

function isReceipt(value: unknown): value is DeferredReceipt {
  const entry = value as Partial<DeferredReceipt> | null;
  return !!entry && typeof entry.messageId === "string" && typeof entry.agentId === "string" && typeof entry.state === "string" && typeof entry.at === "number";
}

function isOwnSend(value: unknown): value is OwnSend {
  const entry = value as Partial<OwnSend> | null;
  return !!entry && typeof entry.agentId === "string" && typeof entry.messageId === "string" && typeof entry.recordedAt === "number";
}

export function normalizeMessage(entry: DeferredMessage): DeferredMessage {
  return {
    messageId: entry.messageId,
    agentId: entry.agentId,
    key: keyOf(entry.messageId, entry.text, typeof entry.key === "string" ? entry.key : null),
    source: typeof entry.source === "string" ? entry.source : "",
    text: entry.text,
    createdAt: entry.createdAt,
    baseline: typeof entry.baseline === "string" ? entry.baseline : null,
    held: typeof entry.held === "string" ? entry.held : null,
    heldAt: typeof entry.heldAt === "number" ? entry.heldAt : null,
    attempts: typeof entry.attempts === "number" ? entry.attempts : 0,
    nextAt: typeof entry.nextAt === "number" ? entry.nextAt : 0,
    sendingAt: typeof entry.sendingAt === "number" ? entry.sendingAt : null,
    direct: entry.direct === true,
    behavior: entry.behavior === "interrupt" ? "interrupt" : "steer",
    outcome: entry.outcome === "unknown" || entry.outcome === "failed" ? entry.outcome : null,
    sendId: typeof entry.sendId === "string" && entry.sendId ? entry.sendId : entry.messageId,
    priorIds: Array.isArray(entry.priorIds) ? entry.priorIds.filter((id): id is string => typeof id === "string").slice(-MAX_PRIOR_IDS) : [],
    firstAttemptAt: typeof entry.firstAttemptAt === "number" ? entry.firstAttemptAt : typeof entry.sendingAt === "number" ? entry.sendingAt : null,
    lastAttemptAt: typeof entry.lastAttemptAt === "number" ? entry.lastAttemptAt : typeof entry.sendingAt === "number" ? entry.sendingAt : null,
    group: typeof entry.group === "string" ? groupOf(entry.group) : null,
    guard: guardOf(entry.guard),
    ...(typeof entry.notBefore === "number" && Number.isFinite(entry.notBefore) ? { notBefore: entry.notBefore } : {}),
    ...(entry.hostQueued === true ? { hostQueued: true } : {}),
  };
}

export function normalizeReceipt(entry: DeferredReceipt): DeferredReceipt {
  return {
    ...entry,
    key: typeof entry.key === "string" ? entry.key : messageIdKey(entry.messageId) ?? "",
    group: typeof entry.group === "string" ? groupOf(entry.group) : null,
    source: typeof entry.source === "string" ? entry.source : "",
    preview: typeof entry.preview === "string" ? entry.preview : "",
    note: typeof entry.note === "string" ? entry.note : "",
  };
}

export function normalizeStore(value: unknown): DeferredStore {
  const raw = value as { version?: unknown; messages?: unknown; receipts?: unknown; sends?: unknown } | null;
  if (!raw || raw.version !== 1 || !Array.isArray(raw.messages) || !Array.isArray(raw.receipts)) throw new Error("unrecognized queue file");
  const messages = raw.messages.filter(isMessage).map(normalizeMessage);
  const receipts = raw.receipts.filter(isReceipt).map(normalizeReceipt);
  return { version: 1, messages, receipts, sends: Array.isArray(raw.sends) ? raw.sends.filter(isOwnSend) : [] };
}

function messageRowState(message: DeferredMessage): "held" | "sending" | "queued" {
  if (message.held) return "held";
  if (message.sendingAt !== null) return "sending";
  return "queued";
}

/**
 * SQLite WAL v2 primary ledger backed by normalized `deferred_messages`, `deferred_receipts`, and `deferred_own_sends`
 * tables in `openUnifiedDb(dirname(file))`. Zero JSON mirror files and zero `.lock` files.
 */
export class DeferredLedger {
  private readonly rootDir: string;
  readonly ledgerKey: string;
  hasMessages: boolean | null = null;

  constructor(
    private readonly file: string,
    private readonly now: () => number,
    private readonly log: (message: string, detail?: unknown) => void,
    private readonly tooManyMessage: () => string,
  ) {
    this.rootDir = dirname(this.file);
    const base = basename(this.file);
    this.ledgerKey = base === "deferred-send.json" ? "default" : base;
  }

  private get dbPath(): string {
    return unifiedDbPath(this.rootDir);
  }

  private readFromDb(db: DatabaseSync): DeferredStore {
    const messageRows = db
      .prepare("SELECT payload_json FROM deferred_messages WHERE ledger_key = ? ORDER BY rowid ASC")
      .all(this.ledgerKey) as Array<{ payload_json: string }>;
    const receiptRows = db
      .prepare("SELECT payload_json FROM deferred_receipts WHERE ledger_key = ? ORDER BY seq ASC")
      .all(this.ledgerKey) as Array<{ payload_json: string }>;
    const sendRows = db
      .prepare("SELECT agent_id, message_id, recorded_at FROM deferred_own_sends WHERE ledger_key = ? ORDER BY recorded_at ASC")
      .all(this.ledgerKey) as Array<{ agent_id: string; message_id: string; recorded_at: number }>;

    const messages: DeferredMessage[] = [];
    for (const row of messageRows) {
      try {
        const parsed: unknown = JSON.parse(row.payload_json);
        if (isMessage(parsed)) messages.push(normalizeMessage(parsed));
      } catch (error) {
        this.log("skipping unreadable deferred_messages row", error instanceof Error ? error.name : "unreadable");
      }
    }
    const receipts: DeferredReceipt[] = [];
    for (const row of receiptRows) {
      try {
        const parsed: unknown = JSON.parse(row.payload_json);
        if (isReceipt(parsed)) receipts.push(normalizeReceipt(parsed));
      } catch (error) {
        this.log("skipping unreadable deferred_receipts row", error instanceof Error ? error.name : "unreadable");
      }
    }
    const sends: OwnSend[] = sendRows.map((row) => ({
      agentId: row.agent_id,
      messageId: row.message_id,
      recordedAt: row.recorded_at,
    }));
    this.hasMessages = messages.length > 0;
    return { version: 1, messages, receipts, sends };
  }

  private writeToDb(db: DatabaseSync, store: DeferredStore): void {
    db.prepare("DELETE FROM deferred_messages WHERE ledger_key = ?").run(this.ledgerKey);
    if (store.messages.length > 0) {
      const insertMsg = db.prepare(
        `INSERT OR REPLACE INTO deferred_messages
           (ledger_key, message_id, agent_id, msg_key, group_key, state, not_before, created_at, payload_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const message of store.messages) {
        insertMsg.run(
          this.ledgerKey,
          message.messageId,
          message.agentId,
          message.key,
          message.group ?? null,
          messageRowState(message),
          typeof message.notBefore === "number" && Number.isFinite(message.notBefore) ? Math.trunc(message.notBefore) : null,
          Math.trunc(message.createdAt),
          JSON.stringify(message),
        );
      }
    }

    db.prepare("DELETE FROM deferred_receipts WHERE ledger_key = ?").run(this.ledgerKey);
    if (store.receipts.length > 0) {
      const insertReceipt = db.prepare(
        `INSERT INTO deferred_receipts
           (ledger_key, message_id, agent_id, msg_key, group_key, state, at, payload_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const receipt of store.receipts) {
        insertReceipt.run(
          this.ledgerKey,
          receipt.messageId,
          receipt.agentId,
          receipt.key,
          receipt.group ?? null,
          receipt.state,
          Math.trunc(receipt.at),
          JSON.stringify(receipt),
        );
      }
    }

    db.prepare("DELETE FROM deferred_own_sends WHERE ledger_key = ?").run(this.ledgerKey);
    if (store.sends.length > 0) {
      const insertSend = db.prepare(
        `INSERT OR REPLACE INTO deferred_own_sends
           (ledger_key, agent_id, message_id, recorded_at)
         VALUES (?, ?, ?, ?)`,
      );
      for (const send of store.sends) {
        insertSend.run(
          this.ledgerKey,
          send.agentId,
          send.messageId,
          Math.trunc(send.recordedAt),
        );
      }
    }
    this.hasMessages = store.messages.length > 0;
  }

  async read(): Promise<DeferredStore> {
    if (!existsSync(this.dbPath)) {
      this.hasMessages = false;
      return empty();
    }
    const db = openUnifiedDb(this.rootDir);
    return this.readFromDb(db);
  }

  change<T>(update: (store: DeferredStore) => T): Promise<T> {
    return enqueueUnifiedDbWrite(this.dbPath, async () => {
      const db = openUnifiedDb(this.rootDir);
      return withUnifiedTx(db, () => {
        const store = this.readFromDb(db);
        const result = update(store);
        const now = this.now();
        const cutoff = now - RECEIPT_MS;
        store.receipts = store.receipts.filter((entry) => entry.at >= cutoff).slice(-MAX_RECEIPTS);
        store.sends = store.sends.filter((entry) => entry.recordedAt >= now - DAY).slice(-MAX_RECEIPTS);
        const serializedBytes = Buffer.byteLength(JSON.stringify(store));
        if (serializedBytes > MAX_FILE_BYTES) throw new Error(this.tooManyMessage());
        this.writeToDb(db, store);
        return result;
      });
    });
  }
}
