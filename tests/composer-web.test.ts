import { act, createElement } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginComposer, PluginComposerSelector } from "@getpaseo/plugin/client";

const state = vi.hoisted(() => ({
  composers: [] as PluginComposer[],
  selectors: [] as PluginComposerSelector[],
}));

vi.mock("@getpaseo/plugin/client", () => ({
  useComposers: (selector: PluginComposerSelector) => {
    state.selectors.push(selector);
    return state.composers;
  },
}));

import { draftFromComposer, useComposerDraft, type ComposerDraft } from "../client/web";

function makeStore(initial = "") {
  let prompt = initial;
  let connected = true;
  let failSet = false;
  const setCalls: string[] = [];
  const snapshot = (): PluginComposer | null => {
    if (!connected) return null;
    const currentPrompt = prompt;
    return {
      context: "agent",
      prompt: currentPrompt,
      attachments: [],
      agent: { provider: "codex", model: null, mode: null, thinking: null, options: {}, metadata: {} },
      setPrompt(text: string) {
        if (failSet) throw new Error("composer unavailable");
        setCalls.push(text);
        prompt = text;
      },
      insertText() {},
      focus: async () => {},
      addAttachment() {},
      removeAttachment() {},
      setProvider: async () => {},
      setModel: async () => {},
      setMode: async () => {},
      setThinking: async () => {},
      setOptions: async () => {},
      setMetadata: async () => {},
    };
  };
  return {
    get prompt() { return prompt; },
    set prompt(value: string) { prompt = value; },
    get connected() { return connected; },
    set connected(value: boolean) { connected = value; },
    set failSet(value: boolean) { failSet = value; },
    setCalls,
    snapshot,
  };
}

let renderer: ReactTestRenderer | undefined;

beforeEach(() => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  state.composers = [];
  state.selectors = [];
});

afterEach(async () => {
  await act(async () => renderer?.unmount());
  renderer = undefined;
});

describe("Paseo 0.22 native composer drafts", () => {
  it("writes via PluginComposer.setPrompt and restores the previous draft across immutable snapshots", () => {
    const store = makeStore("原草稿");
    const draft = draftFromComposer(store.snapshot);
    expect(draft.read()).toBe("原草稿");
    const undo = draft.fill("新提示词", draft.read()!, "replace")!;
    expect(store.prompt).toBe("新提示词");
    expect(store.setCalls).toEqual(["新提示词"]);
    expect(undo.undo()).toBe(true);
    expect(store.prompt).toBe("原草稿");
    expect(undo.undo()).toBe(false);
  });

  it("appends with a blank line and never overwrites an intervening edit", () => {
    const store = makeStore("已有草稿");
    const draft = draftFromComposer(store.snapshot);
    expect(draft.fill("新提示词", "过时的草稿", "replace")).toBeNull();
    const undo = draft.fill("新提示词", store.prompt, "append")!;
    expect(store.prompt).toBe("已有草稿\n\n新提示词");
    store.prompt += "，用户又改了";
    expect(undo.undo()).toBe(false);
    expect(store.prompt).toContain("用户又改了");
  });

  it("refuses undo after sending, disconnecting, or throwing", () => {
    const store = makeStore("");
    const draft = draftFromComposer(store.snapshot);
    const undo = draft.fill("提示词", "", "replace")!;
    store.prompt = "";
    expect(undo.undo()).toBe(false);
    store.prompt = "提示词";
    store.connected = false;
    expect(draft.read()).toBeNull();
    expect(undo.undo()).toBe(false);
    store.connected = true;
    store.failSet = true;
    expect(draft.fill("新内容", "提示词", "replace")).toBeNull();
  });

  it("selects { agentId } or { focused: true } via useComposers and hides absent or ambiguous targets", async () => {
    let latest: ComposerDraft | null = null;
    function Probe({ agentId }: { agentId?: string }) {
      latest = useComposerDraft(agentId);
      return null;
    }

    const store = makeStore("初始草稿");
    state.composers = [store.snapshot()!];
    await act(async () => { renderer = create(createElement(Probe, { agentId: "agent-1" })); });
    expect(state.selectors.at(-1)).toEqual({ agentId: "agent-1" });
    expect(latest!.read()).toBe("初始草稿");

    // Simulates Paseo re-rendering with an immutable snapshot after setPrompt.
    const undo = latest!.fill("填入内容", "初始草稿", "replace")!;
    state.composers = [store.snapshot()!];
    await act(async () => { renderer!.update(createElement(Probe, { agentId: "agent-1" })); });
    expect(latest!.read()).toBe("填入内容");
    expect(undo.undo()).toBe(true);
    expect(store.prompt).toBe("初始草稿");

    // Without agentId, falls back to the focused composer selector.
    state.composers = [store.snapshot()!];
    await act(async () => { renderer!.update(createElement(Probe)); });
    expect(state.selectors.at(-1)).toEqual({ focused: true });
    expect(latest).not.toBeNull();

    // Absent or ambiguous (>1) composer targets hide the draft handle.
    state.composers = [];
    await act(async () => { renderer!.update(createElement(Probe)); });
    expect(latest).toBeNull();

    state.composers = [store.snapshot()!, store.snapshot()!];
    await act(async () => { renderer!.update(createElement(Probe)); });
    expect(latest).toBeNull();
  });
});
