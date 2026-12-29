import { afterEach, describe, expect, it, vi } from "vitest";
// These behavioral suites bind Chinese in setup; locale I/O and settings are covered by i18n.test.ts.
vi.mock("../server/i18n-server", () => ({ createLocaleService: () => ({ dispose() {}, ready: Promise.resolve() }) }));

import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PaseoApi } from "../client/paseo-types";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import contribute from "../index.server";
import { notesDeferred } from "../shared/composer";
import { deferredBadge, type DeferredView } from "../shared/deferred-rpc";
import { checkPromptSend, promptSource, serverCheck } from "../client/composer-send";
import { DEFERRED_POLL_MS, OUTCOME_SHOWN_MS, deferredPollInterval, onItsWayLabel, promptKey, promptRecord, visibleDeferred } from "../client/deferred-state";
import type { DeferredMessage } from "../server/deferred-ledger";
import { DeferredSend } from "../server/deferred-send";
import { applyDeferredEvent } from "../server/deferred-send/state-machine";
import { closeUnifiedDb, openUnifiedDb } from "../server/unified-db";

// 「等这一轮结束再发」 and sending now in the prompt picker: when waiting is offered, what is drawn, and the server's ledger.

const view = (patch: Partial<DeferredView>): DeferredView => ({ messageId: "m-1", agentId: "agent-1", key: "k-1", source: "手记 #3f1c2d4e 提示词", preview: "来源：手记", createdAt: 1, at: 1, state: "queued", note: "已排队", ...patch });

/** A daemon with one agent; `send` records what arrives as its user message and can lose its answer after that. */
function target(provider: string, status = "running", permissions: { id: string }[] = []) {
  const agent = { id: "agent-1", provider, status, pendingPermissions: permissions, activeTurn: status === "running" ? { turnId: "turn-1" } : null, archivedAt: null as string | null, lastUserMessageAt: "2026-10-12T09:00:00.000Z" };
  const sent: unknown[][] = [];
  const users: string[] = [];
  const losing = { count: 0 };
  const paseo = { agents: { ref: () => ({
    refresh: async () => ({ agent: { ...agent } }),
    send: async (...args: unknown[]) => {
      sent.push(args); users.push((args[1] as { messageId: string }).messageId);
      if (losing.count > 0) { losing.count--; throw new Error("agent_request_outcome_unknown"); }
    },
    timeline: { refetch: async () => ({ entries: users.map(clientMessageId => ({ item: { type: "user_message", clientMessageId } })) }) },
  }) } };
  return { agent, sent, users, losing, paseo: paseo as unknown as PaseoApi };
}
const capabilities = { steerableProviders: [] as string[], slashSteerableProviders: [] as string[] };

describe("the offer next to a confirmation", () => {
  it("is made only when the send would interrupt the turn or cancel an approval", async () => {
    const running = target("example-provider");
    expect((await checkPromptSend(running.paseo, "agent-1", "提示词", capabilities)).offer?.label).toBe("等这一轮结束再发");
    const approval = target("codex", "running", [{ id: "permission-1" }]);
    expect((await checkPromptSend(approval.paseo, "agent-1", "提示词", capabilities)).offer?.label).toBe("等审批处理完再发");
    const steering = target("codex");
    expect((await checkPromptSend(steering.paseo, "agent-1", "提示词", capabilities)).offer).toBeNull();
    const idle = target("example-provider", "idle");
    expect((await checkPromptSend(idle.paseo, "agent-1", "提示词", capabilities)).offer).toBeNull();
  });
  it("judges commands into a custom id by the base the server reports", async () => {
    const custom = target("custom-assistant");
    const reported = { steerableProviders: ["custom-assistant"], slashSteerableProviders: [], bases: { "custom-assistant": "codex" } };
    // Codex runs /compact beside the turn: sent at once, nothing to wait for; other commands replace the turn.
    expect((await checkPromptSend(custom.paseo, "agent-1", "/compact", reported)).plan.kind).toBe("send");
    const review = await checkPromptSend(custom.paseo, "agent-1", "/review", reported);
    expect(review.plan.kind).toBe("confirm");
    expect(review.offer?.label).toBe("等这一轮结束再发");
  });
  it("is made next to the server's confirmation too, naming the approval it would cancel", () => {
    const check = serverCheck({ text: "提示词", messageId: "message-0007" }, { status: "confirm", plan: { label: "仍然发送", note: "n", confirm: "Agent 正在等你审批。仍然发送吗？" }, consent: { interrupt: false, approvals: ["permission-9"] } });
    expect(check).toMatchObject({ text: "提示词", messageId: "message-0007", plan: { kind: "confirm", label: "仍然发送" }, consent: { interrupt: false, approvals: ["permission-9"] }, offer: { label: "等审批处理完再发" } });
  });
  it("names the queued prompt by its title, cut well inside the queue's limit", () => {
    expect(promptSource("复核改动")).toBe("指令「复核改动」");
    expect(promptSource("  多行\n标题  ")).toBe("指令「多行 标题」");
    expect(promptSource("")).toBe("指令");
    const long = promptSource("长".repeat(300));
    expect(Array.from(long)).toHaveLength(65);
    expect(long.endsWith("…」")).toBe(true);
  });
});

describe("one delivery of a prompt at a time (review F4, F5)", () => {
  it("finds a prompt's record by its key for this agent: on its way first, else the newest outcome", () => {
    const key = promptKey("来源：手记 #1\n评审");
    const views = [
      view({ messageId: "a", key, state: "canceled", at: 5 }),
      view({ messageId: "b", key, state: "held", at: 2 }),
      view({ messageId: "c", key: promptKey("另一条"), state: "queued", at: 9 }),
      view({ messageId: "d", key, agentId: "agent-2", state: "queued", at: 9 }),
    ];
    expect(promptRecord(views, "agent-1", key)?.state).toBe("held");
    expect(promptRecord(views.slice(0, 1), "agent-1", key)?.state).toBe("canceled");
    expect(promptRecord([view({ messageId: "e", key, state: "sending" }), ...views], "agent-1", key)?.state).toBe("sending");
    expect(promptRecord(views, "agent-2", key)?.messageId).toBe("d");
    expect(promptRecord(views, "agent-1", promptKey("没排过"))).toBeNull();
    expect(promptRecord(undefined, "agent-1", key)).toBeNull();
    expect(onItsWayLabel({ state: "held" })).toBe("在等你确认");
  });
  it("keeps the keys of the first release, so prompts queued before still lock their preview", () => {
    expect(promptKey("来源：手记 #n1\n周报")).toBe("5waoznlinl");
  });
});

describe("what the picker draws", () => {
  it("keeps prompts on their way, shows outcomes for a while, and polls only while one is on its way in front", () => {
    const seen = new Map<string, number>();
    const views = [view({ messageId: "q" }), view({ messageId: "h", state: "held" }), view({ messageId: "g", state: "sending" }), view({ messageId: "s", state: "sent" }), view({ messageId: "u", state: "maybe-sent" }), view({ messageId: "d", state: "discarded" }), view({ messageId: "e", state: "expired" })];
    expect(visibleDeferred(views, 10_000, seen).views.map(entry => entry.messageId)).toEqual(["q", "h", "g", "s", "u", "d", "e"]);
    expect(visibleDeferred(views, 10_000 + OUTCOME_SHOWN_MS.sent + 1, seen).views.map(entry => entry.messageId)).toEqual(["q", "h", "g", "u", "d", "e"]);
    expect(visibleDeferred(views, 10_000 + OUTCOME_SHOWN_MS.expired + 1, seen)).toEqual({ views: [views[0], views[1], views[2]], until: null });
    expect(deferredPollInterval(views, true)).toBe(DEFERRED_POLL_MS);
    expect(deferredPollInterval(views, false)).toBe(false);
    expect(deferredPollInterval([view({ state: "sending" })], true)).toBe(DEFERRED_POLL_MS);
    expect(deferredPollInterval([view({ state: "sent" })], true)).toBe(false);
  });
  it("names sending and the four outcomes in the suite's state colours", () => {
    expect(["sending", "sent", "maybe-sent", "discarded", "expired"].map(state => deferredBadge({ state: state as DeferredView["state"] }))).toEqual([
      { label: "发送中", tone: "warning" }, { label: "已送达", tone: "success" }, { label: "可能已送达", tone: "warning" }, { label: "未发送", tone: "danger" }, { label: "已过期", tone: "danger" },
    ]);
  });
});

describe("project-notes.deferred RPCs", () => {
  const homes: string[] = [];
  afterEach(async () => {
    vi.restoreAllMocks(); vi.unstubAllEnvs();
    closeUnifiedDb();
    // A background send can still close its ledger just after cleanup starts; retry a non-empty directory.
    await Promise.all(homes.splice(0).map(async home => {
      for (let attempt = 0; ; attempt++) {
        try { await rm(home, { recursive: true, force: true }); return; }
        catch (error) { if (attempt >= 5) throw error; await new Promise(resolve => setTimeout(resolve, 40)); }
      }
    }));
  });
  async function plugin(existing?: string) {
    const home = existing ?? await mkdtemp(join(tmpdir(), "notes-deferred-")); if (!existing) homes.push(home);
    vi.stubEnv("PASEO_HOME", home);
    const handlers = new Map<string, (input: unknown, context: unknown) => Promise<unknown>>();
    const cleanup = contribute({ handle: (contract: { name: string }, handler: never) => handlers.set(contract.name, handler) } as unknown as PluginServerContext);
    return { home, call: (contract: { name: string }, input: unknown, paseo: unknown) => handlers.get(contract.name)!(input, { paseo }), cleanup };
  }
  it("every one hands the queue the daemon API, and a queued prompt waits in the plugin's own file under the client's id", async () => {
    const use = vi.spyOn(DeferredSend.prototype, "use");
    const { home, call, cleanup } = await plugin();
    const a = target("example-provider");
    for (const [contract, input] of [
      [notesDeferred.send, { agentId: "agent-1", text: "来源：手记 #1\n其他", messageId: "message-0009", what: "提示词" }],
      [notesDeferred.enqueue, { agentId: "agent-1", text: "来源：手记 #1\n评审", messageId: "message-0001", source: "手记 #3f1c2d4e 提示词" }],
      [notesDeferred.list, { agentId: "agent-1" }],
      [notesDeferred.resume, { messageId: "message-0001" }],
      [notesDeferred.cancel, { messageId: "message-0001" }],
    ] as const) {
      use.mockClear();
      await call(contract, input, a.paseo);
      expect(use, contract.name).toHaveBeenCalledWith(a.paseo);
    }
    const dataRoot = join(home, "plugin-data", "paseo-project-notes");
    // SQLite WAL v2 is the primary store: no legacy deferred-send.json or .lock files are written.
    expect(existsSync(join(dataRoot, "deferred-send.json"))).toBe(false);
    expect(existsSync(join(dataRoot, "deferred-send.json.lock"))).toBe(false);
    const db = openUnifiedDb(dataRoot);
    const receiptRows = db
      .prepare("SELECT payload_json FROM deferred_receipts WHERE ledger_key = 'default' ORDER BY seq ASC")
      .all() as Array<{ payload_json: string }>;
    const receipts = receiptRows.map(row => JSON.parse(row.payload_json) as { messageId: string; state: string; source: string });
    expect(receipts.map(({ messageId, state, source }) => ({ messageId, state, source }))).toEqual([
      { messageId: "message-0001", state: "canceled", source: "手记 #3f1c2d4e 提示词" },
    ]);
    expect(a.sent).toEqual([]);
    await cleanup();
  });
  it("sends the queued prompt with its id once the turn ends", async () => {
    const use = vi.spyOn(DeferredSend.prototype, "use");
    const { call, cleanup } = await plugin();
    const a = target("example-provider");
    expect(await call(notesDeferred.enqueue, { agentId: "agent-1", text: "提示词", messageId: "message-0002" }, a.paseo)).toMatchObject({ state: "queued" });
    Object.assign(a.agent, { status: "idle", activeTurn: null });
    await (use.mock.instances[0] as DeferredSend).flush();
    expect(a.sent).toEqual([["提示词", { activeTurnBehavior: "steer", messageId: "message-0002" }]]);
    expect(await call(notesDeferred.list, { agentId: "agent-1" }, a.paseo)).toMatchObject([{ messageId: "message-0002", state: "sent" }]);
    await cleanup();
  });

  describe("send now: the server plans again from the agent as it is", () => {
    const send = (call: Awaited<ReturnType<typeof plugin>>["call"], a: ReturnType<typeof target>, input: Record<string, unknown>) =>
      call(notesDeferred.send, { agentId: "agent-1", text: "来源：手记 #1\n评审", key: promptKey("来源：手记 #1\n评审"), source: "提示词「评审」", what: "提示词", ...input }, a.paseo) as Promise<{ status: string; consent?: unknown; view?: { messageId: string; state: string; note: string } }>;

    it("confirm round trip: interrupting needs the user's OK, and the same id with the returned consent goes out once", async () => {
      const { call, cleanup } = await plugin();
      const a = target("example-provider");
      const asked = await send(call, a, { messageId: "message-0101", consent: null });
      expect(asked).toMatchObject({ status: "confirm", consent: { interrupt: true, approvals: [] } });
      expect(a.sent).toEqual([]);
      expect(await send(call, a, { messageId: "message-0101", consent: asked.consent })).toMatchObject({ status: "sent", view: { messageId: "message-0101" } });
      expect(a.sent).toEqual([["来源：手记 #1\n评审", { activeTurnBehavior: "interrupt", messageId: "message-0101" }]]);
      await cleanup();
    });

    it("binds a confirmation to the approvals it named: one that replaced them is asked again (R1)", async () => {
      const { call, cleanup } = await plugin();
      const a = target("codex", "running", [{ id: "permission-1" }]);
      const check = await checkPromptSend(a.paseo, "agent-1", "来源：手记 #1\n评审", capabilities);
      a.agent.pendingPermissions = [{ id: "permission-2" }];
      const asked = await send(call, a, { messageId: check.messageId, consent: check.consent });
      expect(asked).toMatchObject({ status: "confirm", consent: { interrupt: false, approvals: ["permission-2"] } });
      expect(a.sent).toEqual([]);
      await cleanup();
    });

    it("existing: a prompt on its way from another picker answers a send under its own id", async () => {
      const { call, cleanup } = await plugin();
      const a = target("example-provider");
      await call(notesDeferred.enqueue, { agentId: "agent-1", text: "来源：手记 #1\n评审", messageId: "message-0102", key: promptKey("来源：手记 #1\n评审") }, a.paseo);
      expect(await send(call, a, { messageId: "message-0103", consent: { interrupt: true, approvals: [] } })).toMatchObject({ status: "existing", view: { messageId: "message-0102", state: "queued" } });
      expect(a.sent).toEqual([]);
      await cleanup();
    });

    it("a send whose answer was lost is held, still held when the plugin opens again, and 仍然发送 finds it instead of sending twice", async () => {
      const first = await plugin();
      const a = target("example-provider", "idle");
      a.losing.count = 1;
      expect(await send(first.call, a, { messageId: "message-0104" })).toMatchObject({ status: "held", view: { state: "held", note: expect.stringContaining("仍然发送") } });
      await first.cleanup();
      const second = await plugin(first.home);
      expect(await second.call(notesDeferred.list, { agentId: "agent-1" }, a.paseo)).toMatchObject([{ messageId: "message-0104", state: "held" }]);
      expect(await second.call(notesDeferred.resume, { messageId: "message-0104" }, a.paseo)).toMatchObject({ state: "sent", note: expect.stringContaining("会话记录里找到") });
      expect(a.sent).toHaveLength(1);
      await second.cleanup();
    });

    it("plans a custom id by the daemon's provider config", async () => {
      const { home, call, cleanup } = await plugin();
      await writeFile(join(home, "config.json"), JSON.stringify({ agents: { providers: { "custom-assistant": { extends: "codex" } } } }));
      const a = target("custom-assistant");
      expect(await send(call, a, { messageId: "message-0105", consent: null })).toMatchObject({ status: "sent" });
      expect(a.sent).toEqual([["来源：手记 #1\n评审", { activeTurnBehavior: "steer", messageId: "message-0105" }]]);
      await cleanup();
    });
  });

  describe("Paseo 0.22 native AgentQueue delegation", () => {
    function nativeTarget(provider: string, status = "running", permissions: { id: string }[] = []) {
      const agent = { id: "agent-1", provider, status, pendingPermissions: permissions, activeTurn: status === "running" ? { turnId: "turn-1" } : null, archivedAt: null as string | null, lastUserMessageAt: "2026-10-12T09:00:00.000Z" };
      const sent: unknown[][] = [];
      const queueItems: Array<{ id: string; text: string }> = [];
      const listeners = new Set<(state: { held: boolean; items: Array<{ id: string }> }) => void>();
      const emit = () => {
        const snapshot = { held: false, items: queueItems.map(item => ({ id: item.id })) };
        for (const fn of listeners) fn(snapshot);
      };
      const withdrawn: string[] = [];
      const promoted: Array<{ messageId: string; behavior: string }> = [];
      let dispatchingId: string | null = null;

      const paseo = {
        agents: {
          ref: () => ({
            refresh: async () => ({ agent: { ...agent } }),
            send: async (text: string, options: { activeTurnBehavior: string; messageId: string }) => {
              sent.push([text, options]);
              if (options.activeTurnBehavior === "queue" && agent.status === "running") {
                queueItems.push({ id: options.messageId, text });
                emit();
              }
            },
            timeline: { refetch: async () => ({ entries: [] }) },
            queue: {
              list: async () => ({ held: false, items: queueItems.map(item => ({ id: item.id })) }),
              withdraw: async (messageId: string) => {
                if (dispatchingId === messageId) return { withdrawn: false as const, reason: "already_dispatching" as const };
                const idx = queueItems.findIndex(item => item.id === messageId);
                if (idx === -1) return { withdrawn: false as const, reason: "not_found" as const };
                const [item] = queueItems.splice(idx, 1);
                withdrawn.push(messageId);
                emit();
                return { withdrawn: true as const, item: { id: item!.id } };
              },
              promote: async (messageId: string, behavior: "steer" | "interrupt") => {
                const idx = queueItems.findIndex(item => item.id === messageId);
                if (idx === -1) return { promoted: false as const, reason: "not_found" as const };
                queueItems.splice(idx, 1);
                promoted.push({ messageId, behavior });
                emit();
                return { promoted: true as const, dispatchedIds: [messageId] };
              },
              subscribe: (listener: (state: { held: boolean; items: Array<{ id: string }> }) => void) => {
                listeners.add(listener);
                return () => { listeners.delete(listener); };
              },
            },
          }),
        },
      };
      return {
        agent, sent, queueItems, withdrawn, promoted,
        setDispatching: (id: string | null) => { dispatchingId = id; },
        dispatchAll: () => { queueItems.splice(0); Object.assign(agent, { status: "idle", activeTurn: null }); emit(); },
        paseo: paseo as unknown as PaseoApi,
      };
    }

    it("delegates plain follow-ups to Paseo native AgentQueue and settles automatically via queue.subscribe", async () => {
      const { call, cleanup } = await plugin();
      const a = nativeTarget("example-provider", "running");
      const queued = await call(notesDeferred.enqueue, { agentId: "agent-1", text: "等这轮完", messageId: "native-001" }, a.paseo);
      expect(queued).toMatchObject({ messageId: "native-001", state: "queued" });
      expect(a.sent).toEqual([["等这轮完", { activeTurnBehavior: "queue", messageId: "native-001" }]]);
      expect(a.queueItems.map(i => i.id)).toEqual(["native-001"]);

      // Daemon finishes active turn and dispatches the native queue entry: subscription settles ledger immediately.
      a.dispatchAll();
      await vi.waitFor(async () => {
        const listed = await call(notesDeferred.list, { agentId: "agent-1" }, a.paseo);
        expect(listed).toMatchObject([{ messageId: "native-001", state: "sent" }]);
      });
      await cleanup();
    });

    it("withdraws from native AgentQueue on cancel and rejects when already_dispatching", async () => {
      const { call, cleanup } = await plugin();
      const a = nativeTarget("example-provider", "running");
      await call(notesDeferred.enqueue, { agentId: "agent-1", text: "可取消", messageId: "native-002" }, a.paseo);
      a.setDispatching("native-002");
      await expect(call(notesDeferred.cancel, { messageId: "native-002" }, a.paseo)).rejects.toThrow("来不及取消");

      a.setDispatching(null);
      expect(await call(notesDeferred.cancel, { messageId: "native-002" }, a.paseo)).toMatchObject({ messageId: "native-002", state: "canceled" });
      expect(a.withdrawn).toEqual(["native-002"]);
      await cleanup();
    });

    it("promotes native AgentQueue entries on resume(..., { now: true }) and holds approval-blocked messages locally", async () => {
      const home = await mkdtemp(join(tmpdir(), "notes-native-queue-"));
      homes.push(home);
      const ledger = new DeferredSend({ file: join(home, "deferred-send.json"), capabilities: () => ({ steerable: ["codex"], slashSteerable: [] }) });
      try {
        const a = nativeTarget("codex", "running");
        await ledger.enqueue({ agentId: "agent-1", text: "立刻插话", messageId: "native-003" }, a.paseo as never);
        expect(await ledger.resume("native-003", a.paseo as never, { now: true })).toMatchObject({ messageId: "native-003", state: "sent" });
        expect(a.promoted).toEqual([{ messageId: "native-003", behavior: "steer" }]);

        // When permissions are pending, message stays plugin-queued so it never cancels approvals.
        const b = nativeTarget("codex", "running", [{ id: "perm-1" }]);
        await ledger.enqueue({ agentId: "agent-2", text: "等审批完", messageId: "native-004" }, b.paseo as never);
        expect(b.sent).toEqual([]);
      } finally {
        ledger.stop();
      }
    });

    it("delivers scheduled notBefore messages automatically when due via croner", async () => {
      const home = await mkdtemp(join(tmpdir(), "notes-croner-"));
      homes.push(home);
      const ledger = new DeferredSend({ file: join(home, "deferred-send.json"), pollMs: 60_000 });
      try {
        const a = target("example-provider", "idle");
        const dueAt = Date.now() + 180;
        const queued = await ledger.enqueue({ agentId: "agent-1", text: "定时发送测试", messageId: "sched-001", notBefore: dueAt }, a.paseo as never);
        expect(queued).toMatchObject({ messageId: "sched-001", state: "queued", notBefore: dueAt });
        expect(a.sent).toEqual([]);
        await vi.waitFor(async () => {
          expect(a.sent).toEqual([["定时发送测试", { activeTurnBehavior: "steer", messageId: "sched-001" }]]);
        }, { timeout: 3_000 });
      } finally {
        ledger.stop();
      }
    });
  });
});

describe("deferred-send pure state-machine reducer", () => {
  const baseMessage = (patch: Partial<DeferredMessage> = {}): DeferredMessage => ({
    messageId: "m-1",
    agentId: "agent-1",
    key: "k-1",
    source: "test",
    text: "hello",
    createdAt: 1_000,
    baseline: "2026-10-12T09:00:00.000Z",
    held: null,
    heldAt: null,
    attempts: 0,
    nextAt: 0,
    sendingAt: null,
    direct: false,
    behavior: "steer",
    outcome: null,
    sendId: "m-1",
    priorIds: [],
    firstAttemptAt: null,
    lastAttemptAt: null,
    group: null,
    guard: null,
    ...patch,
  });

  it("applies claim_send, retry_backoff, hold_* and resume transitions without mutating input", () => {
    const initial = baseMessage({ notBefore: 9_999 });
    const claimed = applyDeferredEvent(initial, { type: "claim_send", at: 2_000 });
    expect(initial.sendingAt).toBeNull();
    expect(claimed).toMatchObject({ sendingAt: 2_000, firstAttemptAt: 2_000, lastAttemptAt: 2_000 });

    const backedOff = applyDeferredEvent(claimed, { type: "retry_backoff", at: 3_000, maxAttempts: 3, failureNote: "failed 3x" });
    expect(backedOff).toMatchObject({ attempts: 1, nextAt: 5_000, held: null });

    const heldRepeated = applyDeferredEvent(
      { ...backedOff, attempts: 2 },
      { type: "retry_backoff", at: 6_000, maxAttempts: 3, failureNote: "failed 3x" },
    );
    expect(heldRepeated).toMatchObject({ attempts: 3, held: "failed 3x", heldAt: 6_000, outcome: "failed" });

    const heldUnknown = applyDeferredEvent(claimed, { type: "hold_unknown", note: "unknown", at: 4_000, clearSending: true });
    expect(heldUnknown).toMatchObject({ held: "unknown", heldAt: 4_000, outcome: "unknown", sendingAt: null });

    const resumed = applyDeferredEvent(heldUnknown, {
      type: "resume",
      at: 7_000,
      baseline: "2026-10-12T10:00:00.000Z",
      nextSendId: "m-1-retry",
      immediate: true,
    });
    expect(resumed).toMatchObject({
      held: null,
      heldAt: null,
      attempts: 0,
      nextAt: 0,
      sendingAt: null,
      baseline: "2026-10-12T10:00:00.000Z",
      direct: false,
      outcome: null,
      sendId: "m-1-retry",
      priorIds: ["m-1"],
      notBefore: 7_000,
    });

    const hostQueued = applyDeferredEvent(initial, { type: "mark_host_queued" });
    expect(hostQueued.hostQueued).toBe(true);
    const guardHeld = applyDeferredEvent(initial, { type: "hold_guard", note: "guard err", at: 8_000 });
    expect(guardHeld).toMatchObject({ held: "guard err", heldAt: 8_000 });
    const cleared = applyDeferredEvent(claimed, { type: "clear_sending", restore: { sendingAt: null, firstAttemptAt: null, lastAttemptAt: null } });
    expect(cleared).toMatchObject({ sendingAt: null, firstAttemptAt: null, lastAttemptAt: null });
  });
});
