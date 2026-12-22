import { afterEach, describe, expect, it, vi } from "vitest";
import { PROTOCOL_MARK } from "../shared/canvas/runtime-constants";
import { fromRuntimeSchema } from "../shared/canvas/runtime-protocol";
import { handleInteractClick } from "../client/canvas/iframe-runtime/shared";
import { RUNTIME_SOURCE } from "../client/canvas/generated/runtime-source";
import { PREVIEW_SOURCE } from "../client/canvas/generated/preview-source";
import en from "../client/canvas/locales/en.json";
import zhCN from "../client/canvas/locales/zh-CN.json";

const originalWindow = (globalThis as { window?: unknown }).window;
const originalElement = (globalThis as { Element?: unknown }).Element;
const originalLocation = (globalThis as { location?: unknown }).location;

class FakeElement {
  isConnected = true;
  private attrs: Record<string, string>;
  private parent: FakeElement | null;
  constructor(
    readonly tagName: string,
    attrs: Record<string, string> = {},
    parent: FakeElement | null = null,
  ) {
    this.attrs = attrs;
    this.parent = parent;
  }
  getAttribute(name: string): string | null {
    return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name]! : null;
  }
  closest(selector: string): FakeElement | null {
    const parts = selector.split(",").map((s) => s.trim());
    let cur: FakeElement | null = this;
    while (cur) {
      for (const part of parts) {
        if (part === "[data-dc-link]" && cur.getAttribute("data-dc-link") !== null) return cur;
        if (part === "a[href]" && cur.tagName === "A" && cur.getAttribute("href") !== null) return cur;
        if (part === cur.tagName.toLowerCase()) return cur;
      }
      cur = cur.parent;
    }
    return null;
  }
}

afterEach(() => {
  if (originalWindow === undefined) delete (globalThis as { window?: unknown }).window;
  else (globalThis as { window?: unknown }).window = originalWindow;
  if (originalElement === undefined) delete (globalThis as { Element?: unknown }).Element;
  else (globalThis as { Element?: unknown }).Element = originalElement;
  if (originalLocation === undefined) delete (globalThis as { location?: unknown }).location;
  else (globalThis as { location?: unknown }).location = originalLocation;
});

describe("canvas Cmd/Ctrl+Click pass-through interaction", () => {
  it("validates interact-hold runtime messages in both directions", () => {
    const onMsg = { mark: PROTOCOL_MARK, type: "interact-hold", on: true };
    const offMsg = { mark: PROTOCOL_MARK, type: "interact-hold", on: false };
    expect(fromRuntimeSchema.parse(onMsg)).toEqual(onMsg);
    expect(fromRuntimeSchema.parse(offMsg)).toEqual(offMsg);
    expect(fromRuntimeSchema.safeParse({ mark: PROTOCOL_MARK, type: "interact-hold", on: "yes" }).success).toBe(false);
  });

  it("navigates inter-artboard links, handles hash anchors in-place, and leaves normal buttons untouched", () => {
    const postMessage = vi.fn();
    const fakeLocation = { hash: "" };
    (globalThis as { window?: unknown }).window = { parent: { postMessage } };
    (globalThis as { Element?: unknown }).Element = FakeElement;
    (globalThis as { location?: unknown }).location = fakeLocation;

    const isOurs = () => false;
    const makeEvent = (target: FakeElement) => {
      const preventDefault = vi.fn();
      const stopPropagation = vi.fn();
      return { event: { target, preventDefault, stopPropagation } as unknown as MouseEvent, preventDefault, stopPropagation };
    };

    // 1. data-dc-link jumps to target artboard
    const dcLink = new FakeElement("BUTTON", { "data-dc-link": "sub-page" });
    const e1 = makeEvent(dcLink);
    handleInteractClick(e1.event, isOurs);
    expect(e1.preventDefault).toHaveBeenCalledTimes(1);
    expect(e1.stopPropagation).not.toHaveBeenCalled();
    expect(postMessage).toHaveBeenLastCalledWith({ mark: PROTOCOL_MARK, type: "navigate", artboard: "sub-page" }, "*");

    // 2. <a href="detail.html"> jumps to linked artboard file
    const fileAnchor = new FakeElement("A", { href: "detail.html" });
    const e2 = makeEvent(fileAnchor);
    handleInteractClick(e2.event, isOurs);
    expect(e2.preventDefault).toHaveBeenCalledTimes(1);
    expect(postMessage).toHaveBeenLastCalledWith({ mark: PROTOCOL_MARK, type: "navigate", file: "detail.html" }, "*");

    // 3. <a href="#sec2"> prevents browser Cmd/Ctrl+Click new-tab navigation and updates hash in-place
    const hashAnchor = new FakeElement("A", { href: "#sec2" });
    const e3 = makeEvent(hashAnchor);
    handleInteractClick(e3.event, isOurs);
    expect(e3.preventDefault).toHaveBeenCalledTimes(1);
    expect(e3.stopPropagation).not.toHaveBeenCalled();
    expect(fakeLocation.hash).toBe("#sec2");

    // 4. Regular interactive button passes through completely unmodified
    const button = new FakeElement("BUTTON");
    const e4 = makeEvent(button);
    handleInteractClick(e4.event, isOurs);
    expect(e4.preventDefault).not.toHaveBeenCalled();
    expect(e4.stopPropagation).not.toHaveBeenCalled();
    expect(postMessage).toHaveBeenCalledTimes(2);
  });

  it("ships interact-hold cursor/passthrough and preview-mode Cmd/Ctrl annotate support in compiled runtimes and both locales", () => {
    expect(RUNTIME_SOURCE).toContain("interact-hold");
    expect(RUNTIME_SOURCE).toContain("host-options");
    expect(RUNTIME_SOURCE).toContain("data-dc-interact");
    expect(PREVIEW_SOURCE).toContain("metaKey");
    expect(zhCN.interactPill).toBeTruthy();
    expect(zhCN.presentAnnotatePill).toBeTruthy();
    expect(zhCN.shortcutInteract).toBeTruthy();
    expect(en.interactPill).toBeTruthy();
    expect(en.presentAnnotatePill).toBeTruthy();
    expect(en.shortcutInteract).toBeTruthy();
  });
});
