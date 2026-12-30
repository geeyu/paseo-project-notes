import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";

const platformState = vi.hoisted(() => ({ os: "web" as string }));

vi.mock("react-native", () => ({
  View: "View",
  Text: "Text",
  Pressable: "Pressable",
  Platform: { get OS() { return platformState.os; } },
  StyleSheet: { hairlineWidth: 1 },
}));

await import("../client/platform/capabilities");
const {
  KEY_SCOPE_PRIORITY,
  activeKeyScopeCount,
  registerKeyScope,
  resetKeyScopes,
  useKeyScope,
} = await import("../client/platform/key-scope");
const {
  createCommandRegistry,
  formatShortcutLabel,
} = await import("../client/platform/command-registry");
const {
  clearMemoryStorage,
  hydrateStorageKeys,
  readStorage,
  registerNativeStorageBridge,
  removeStorage,
  writeStorage,
} = await import("../client/platform/storage");

describe("client/platform/key-scope LIFO keyboard manager", () => {
  let listeners: Array<{ type: string; handler: (ev: Record<string, unknown>) => void }>;
  const savedWindow = (globalThis as Record<string, unknown>).window;
  const savedDocument = (globalThis as Record<string, unknown>).document;

  beforeEach(() => {
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    platformState.os = "web";
    listeners = [];
    resetKeyScopes();
    (globalThis as Record<string, unknown>).window = {
      addEventListener: (type: string, handler: (ev: Record<string, unknown>) => void) => {
        listeners.push({ type, handler });
      },
      removeEventListener: (type: string, handler: (ev: Record<string, unknown>) => void) => {
        const idx = listeners.findIndex(item => item.type === type && item.handler === handler);
        if (idx >= 0) listeners.splice(idx, 1);
      },
    };
    (globalThis as Record<string, unknown>).document = {
      activeElement: null,
      querySelectorAll: () => [],
      querySelector: () => null,
    };
  });

  afterEach(() => {
    resetKeyScopes();
    if (savedWindow === undefined) delete (globalThis as Record<string, unknown>).window;
    else (globalThis as Record<string, unknown>).window = savedWindow;
    if (savedDocument === undefined) delete (globalThis as Record<string, unknown>).document;
    else (globalThis as Record<string, unknown>).document = savedDocument;
  });

  function fireKey(key: string, extra: Record<string, unknown> = {}) {
    const entry = listeners.find(item => item.type === "keydown");
    const event = {
      key,
      code: key,
      metaKey: false,
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
      repeat: false,
      defaultPrevented: false,
      target: { tagName: "DIV", isContentEditable: false, closest: () => null },
      preventDefault: vi.fn(),
      stopPropagation: vi.fn(),
      stopImmediatePropagation: vi.fn(),
      ...extra,
    };
    entry?.handler(event);
    return event;
  }

  it("exports exact locked KEY_SCOPE_PRIORITY tiers", () => {
    expect(KEY_SCOPE_PRIORITY).toEqual({
      BASE: 0,
      PANEL: 10,
      DRAWER: 20,
      MODAL: 30,
      SUB_MODAL: 35,
      PRESENT: 40,
      POPOVER: 50,
      CONFIRM: 60,
    });
  });

  it("attaches only ONE global keydown listener and dispatches by (priority DESC, registrationOrder DESC)", () => {
    const order: string[] = [];
    const offBase = registerKeyScope(KEY_SCOPE_PRIORITY.BASE, () => { order.push("base"); });
    const offModal1 = registerKeyScope(KEY_SCOPE_PRIORITY.MODAL, () => { order.push("modal-1"); });
    const offModal2 = registerKeyScope(KEY_SCOPE_PRIORITY.MODAL, () => { order.push("modal-2"); });
    const offConfirm = registerKeyScope(KEY_SCOPE_PRIORITY.CONFIRM, () => { order.push("confirm"); return false; });

    // Single global listener regardless of how many scopes are active.
    expect(listeners.filter(item => item.type === "keydown")).toHaveLength(1);
    expect(activeKeyScopeCount()).toBe(4);

    fireKey("Escape");
    // Confirm -> modal-2 (LIFO) -> modal-1; BASE is muted while MODAL+ is mounted!
    expect(order).toEqual(["confirm", "modal-2", "modal-1"]);

    // Returning true from a higher scope consumes the event and stops all lower scopes.
    order.length = 0;
    const offPopover = registerKeyScope(KEY_SCOPE_PRIORITY.POPOVER, ev => {
      order.push("popover");
      ev.preventDefault();
      ev.stopPropagation();
      return true;
    });
    const ev = fireKey("Escape");
    expect(order).toEqual(["confirm", "popover"]);
    expect(ev.preventDefault).toHaveBeenCalledTimes(1);
    expect(ev.stopPropagation).toHaveBeenCalledTimes(1);
    expect(ev.stopImmediatePropagation).toHaveBeenCalledTimes(1);

    offPopover();
    offConfirm();
    offModal2();
    offModal1();
    // Once MODAL+ scopes close, BASE resumes receiving events.
    order.length = 0;
    fireKey("j");
    expect(order).toEqual(["base"]);

    offBase();
    expect(listeners).toHaveLength(0);
    expect(activeKeyScopeCount()).toBe(0);
  });

  it("works cleanly via React useKeyScope hook, detects editable targets, and is a no-op on native", async () => {
    const received: Array<{ key: string; editable: boolean }> = [];
    function Probe({ enabled }: { enabled: boolean }) {
      useKeyScope(KEY_SCOPE_PRIORITY.MODAL, ev => {
        received.push({ key: ev.key, editable: ev.targetIsEditable });
        return true;
      }, enabled);
      return null;
    }

    let renderer!: ReactTestRenderer;
    await act(async () => { renderer = create(createElement(Probe, { enabled: true })); });
    expect(listeners).toHaveLength(1);

    fireKey("a", { target: { tagName: "INPUT", isContentEditable: false, closest: () => null } });
    fireKey("Escape");
    expect(received).toEqual([
      { key: "a", editable: true },
      { key: "Escape", editable: false },
    ]);

    await act(async () => { renderer.update(createElement(Probe, { enabled: false })); });
    expect(listeners).toHaveLength(0);
    await act(async () => { renderer.unmount(); });

    // Native platform registers zero DOM listeners.
    platformState.os = "ios";
    await act(async () => { renderer = create(createElement(Probe, { enabled: true })); });
    expect(listeners).toHaveLength(0);
    await act(async () => { renderer.unmount(); });
  });
});

describe("client/platform/command-registry", () => {
  it("registers commands, matches shortcuts respecting scope & when guards, and formats shortcut labels", () => {
    const registry = createCommandRegistry();
    let active = true;
    const ran: string[] = [];
    const unregister = registry.registerMany([
      {
        id: "board.search",
        title: "Search",
        scope: "board",
        shortcut: { key: "/" },
        when: () => active,
        execute: () => { ran.push("search"); },
      },
      {
        id: "global.palette",
        title: "Palette",
        scope: "global",
        shortcut: { key: "k", meta: true },
        execute: () => { ran.push("palette"); },
      },
    ]);

    expect(formatShortcutLabel({ key: "k", meta: true })).toBe("⌘K");
    expect(formatShortcutLabel({ key: "Escape" })).toBe("Esc");
    expect(registry.list({ scope: "board" }).map(c => c.id)).toEqual(["board.search", "global.palette"]);

    const matched = registry.matchShortcut({ key: "/", metaKey: false, ctrlKey: false, altKey: false, shiftKey: false }, "board");
    expect(matched?.id).toBe("board.search");
    expect(registry.execute(matched!.id)).toBe(true);
    expect(ran).toEqual(["search"]);

    active = false;
    expect(registry.matchShortcut({ key: "/", metaKey: false, ctrlKey: false, altKey: false, shiftKey: false }, "board")).toBeNull();
    expect(registry.list({ scope: "board" }).map(c => c.id)).toEqual(["global.palette"]);

    unregister();
    expect(registry.list()).toEqual([]);
  });
});

describe("client/platform/storage cross-platform persistence", () => {
  afterEach(() => {
    registerNativeStorageBridge(null);
    clearMemoryStorage();
    platformState.os = "web";
  });

  it("persists values on native via session memory and optional async/sync bridge instead of silently dropping state", async () => {
    platformState.os = "ios";
    clearMemoryStorage();
    registerNativeStorageBridge(null);

    // Without external bridge, native still retains writes in shared global memory across remounts.
    expect(readStorage("k1")).toEqual({ available: true, value: null });
    writeStorage("k1", "saved-native");
    expect(readStorage("k1")).toEqual({ available: true, value: "saved-native" });
    removeStorage("k1");
    expect(readStorage("k1")).toEqual({ available: true, value: null });

    // With async AsyncStorage-like bridge, hydrate + write-through both work cleanly.
    const backing = new Map<string, string>([["hydrated", "yes"]]);
    registerNativeStorageBridge({
      getItem: async key => backing.get(key) ?? null,
      setItem: async (key, value) => { backing.set(key, value); },
      removeItem: async key => { backing.delete(key); },
    });
    await hydrateStorageKeys(["hydrated"]);
    expect(readStorage("hydrated")).toEqual({ available: true, value: "yes" });
    writeStorage("pref.filter", "false");
    expect(backing.get("pref.filter")).toBe("false");
  });
});
