import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("react-native", () => ({ Pressable: "Pressable", Text: "Text", View: "View", SafeAreaView: "SafeAreaView", KeyboardAvoidingView: "KeyboardAvoidingView" }));
vi.mock("@getpaseo/plugin/client", () => ({ useRpc: () => async () => ({}) }));
vi.mock("@getpaseo/plugin/client/react-native", () => ({
  Icon: "Icon",
  Modal: Object.assign(() => null, { Content: () => null }),
}));
vi.mock("../client/kit", () => ({
  Banner: "Banner", Button: "Button", Skeleton: "Skeleton", fontSize: {}, hairline: 1, radius: {}, space: {}, toneColor: () => "#000",
}));

// Fresh module graph per case: `client/prefs` keeps a module-level in-memory fallback map.
async function load() {
  vi.resetModules();
  const prefs = await import("../client/prefs");
  const onboarding = await import("../client/onboarding");
  return { ...prefs, readOnboarded: onboarding.readOnboarded };
}

const mapStorage = (initial: Record<string, string> = {}) => {
  const data = new Map(Object.entries(initial));
  return {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value); },
    data,
  };
};

afterEach(() => { vi.unstubAllGlobals(); });

describe("preferences storage", () => {
  it("reports storage unavailable and skips the onboarding guide without window", async () => {
    const { readPref, readOnboarded } = await load();
    expect(readPref("project-notes.test.missing")).toEqual({ available: false, value: null });
    expect(readOnboarded()).toBe(true);
  });

  it("treats a throwing localStorage getter as unavailable instead of prompting onboarding", async () => {
    const blocked = {};
    Object.defineProperty(blocked, "localStorage", { get() { throw new Error("SecurityError"); } });
    vi.stubGlobal("window", blocked);
    const { readPref, readOnboarded } = await load();
    expect(readPref("project-notes.test.blocked")).toEqual({ available: false, value: null });
    expect(readOnboarded()).toBe(true);
  });

  it("keeps writes in memory and skips onboarding when storage reads and writes throw", async () => {
    const failing = {
      getItem() { throw new Error("blocked"); },
      setItem() { throw new Error("blocked"); },
    };
    vi.stubGlobal("window", { localStorage: failing });
    const { readPref, writePref, readOnboarded } = await load();
    expect(readPref("project-notes.test.failing")).toEqual({ available: false, value: null });
    expect(() => { writePref("project-notes.test.failing", "1"); }).not.toThrow();
    expect(readPref("project-notes.test.failing")).toEqual({ available: false, value: "1" });
    expect(readOnboarded()).toBe(true);
  });

  it("distinguishes an unset key from unavailable storage and shows the guide on first run", async () => {
    const storage = mapStorage();
    vi.stubGlobal("window", { localStorage: storage });
    const { readPref, writePref, readOnboarded } = await load();
    expect(readPref("project-notes.test.unset")).toEqual({ available: true, value: null });
    expect(readOnboarded()).toBe(false);
    writePref("project-notes.onboarded", "1");
    expect(readPref("project-notes.onboarded")).toEqual({ available: true, value: "1" });
    expect(storage.data.get("project-notes.onboarded")).toBe("1");
    expect(readOnboarded()).toBe(true);
  });
});
