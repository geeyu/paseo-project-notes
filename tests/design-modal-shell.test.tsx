import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement, forwardRef, type ReactNode } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { setTextSource, translator } from "../shared/i18n";

type FakeElement = {
  id: string;
  attributes: Record<string, string>;
  style: Record<string, string>;
  parentElement: FakeElement | null;
  children: FakeElement[];
  readonly nextElementSibling: FakeElement | null;
  setAttribute(name: string, value: string): void;
  getAttribute(name: string): string | null;
  appendChild(child: FakeElement): FakeElement;
  insertBefore(child: FakeElement, refNode: FakeElement | null): FakeElement;
  removeChild(child: FakeElement): FakeElement;
  contains(other: unknown): boolean;
  closest(selector: string): FakeElement | null;
};

function makeEl(id = "", attrs: Record<string, string> = {}): FakeElement {
  const el: FakeElement = {
    id,
    attributes: { ...attrs },
    style: {},
    parentElement: null,
    children: [],
    get nextElementSibling() {
      if (!el.parentElement) return null;
      const idx = el.parentElement.children.indexOf(el);
      return idx >= 0 ? (el.parentElement.children[idx + 1] ?? null) : null;
    },
    setAttribute(name, value) { el.attributes[name] = value; },
    getAttribute(name) { return el.attributes[name] ?? null; },
    appendChild(child) {
      if (child.parentElement) child.parentElement.removeChild(child);
      child.parentElement = el;
      el.children.push(child);
      return child;
    },
    insertBefore(child, refNode) {
      if (child.parentElement) child.parentElement.removeChild(child);
      child.parentElement = el;
      const idx = refNode ? el.children.indexOf(refNode) : -1;
      if (idx >= 0) el.children.splice(idx, 0, child);
      else el.children.push(child);
      return child;
    },
    removeChild(child) {
      const idx = el.children.indexOf(child);
      if (idx >= 0) el.children.splice(idx, 1);
      child.parentElement = null;
      return child;
    },
    contains(other) {
      if (other === el) return true;
      return el.children.some(child => child.contains(other));
    },
    closest(selector) {
      const selectors = selector.split(",").map(s => s.trim());
      for (let cur: FakeElement | null = el; cur; cur = cur.parentElement) {
        for (const item of selectors) {
          if (item === "#overlay-root" && cur.id === "overlay-root") return cur;
          if (item === '[role="dialog"]' && cur.attributes.role === "dialog") return cur;
          if (item === '[aria-modal="true"]' && cur.attributes["aria-modal"] === "true") return cur;
        }
      }
      return null;
    },
  };
  return el;
}

const probe = vi.hoisted(() => ({
  os: "web",
  modalProps: [] as Array<Record<string, unknown>>,
  portalHost: null as FakeElement | null,
  anchorNode: null as FakeElement | null,
  withModal: true,
}));

vi.mock("react-native", () => {
  const ForwardModal = forwardRef<unknown, { visible?: boolean; transparent?: boolean; animationType?: string; onRequestClose?: () => void; children?: ReactNode }>(
    function MockRNModal(props, _ref) {
      probe.modalProps.push({
        visible: props.visible,
        transparent: props.transparent,
        animationType: props.animationType,
        onRequestClose: props.onRequestClose,
      });
      return props.visible === false ? null : createElement("RNModalPortal", null, props.children);
    },
  );
  const View = forwardRef<unknown, Record<string, unknown>>(function MockView(props, ref) {
    if (ref && typeof ref === "object" && "current" in ref) {
      (ref as { current: unknown }).current = probe.anchorNode;
    }
    return createElement("View", props, props.children as ReactNode);
  });
  return {
    View,
    Text: "Text",
    Pressable: "Pressable",
    Platform: { get OS() { return probe.os; } },
    StyleSheet: { hairlineWidth: 1 },
    get Modal() { return probe.withModal ? ForwardModal : undefined; },
  };
});

const { DesktopDesignModalShell, WebOverlayPortal, portal } = await import("../client/design-modal-shell");
const theme = { colors: Object.fromEntries(["surface0", "surface1", "surface2", "border", "foreground", "foregroundMuted", "accent", "accentForeground"].map(key => [key, "#000000"])) } as never;

describe("WebOverlayPortal & DesktopDesignModalShell", () => {
  let body: FakeElement;
  let rootEl: FakeElement;
  let overlayRoot: FakeElement;
  let insertBeforeSpy: ReturnType<typeof vi.fn<(child: FakeElement, refNode: FakeElement | null) => FakeElement>>;
  let queryMatch: string | null;
  let windowListeners: Array<{ type: string; capture: boolean; handler: (event: unknown) => void }>;
  const savedGlobals: Record<string, unknown> = {};

  beforeEach(() => {
    probe.os = "web";
    probe.modalProps.length = 0;
    probe.withModal = true;
    queryMatch = null;
    windowListeners = [];
    setTextSource({ ready: () => Promise.resolve(), translator: () => translator(), subscribe: () => () => undefined });
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

    body = makeEl("body");
    rootEl = makeEl("root");
    overlayRoot = makeEl("overlay-root");
    overlayRoot.style.zIndex = "1";
    body.appendChild(rootEl);
    body.appendChild(overlayRoot);

    const portalHost = makeEl("");
    const modalAnimation = makeEl("");
    const anchor = makeEl("");
    portalHost.appendChild(modalAnimation);
    modalAnimation.appendChild(anchor);
    body.appendChild(portalHost);
    probe.portalHost = portalHost;
    probe.anchorNode = anchor;

    const origInsertBefore = body.insertBefore.bind(body);
    insertBeforeSpy = vi.fn<(child: FakeElement, refNode: FakeElement | null) => FakeElement>((child, refNode) => origInsertBefore(child, refNode));
    body.insertBefore = insertBeforeSpy;

    for (const key of ["document", "window", "Element"]) {
      savedGlobals[key] = (globalThis as Record<string, unknown>)[key];
    }
    class FakeElementCtor {}
    Object.setPrototypeOf(portalHost, FakeElementCtor.prototype);
    Object.setPrototypeOf(overlayRoot, FakeElementCtor.prototype);
    Object.setPrototypeOf(rootEl, FakeElementCtor.prototype);
    Object.setPrototypeOf(anchor, FakeElementCtor.prototype);
    (globalThis as Record<string, unknown>).Element = FakeElementCtor;
    (globalThis as Record<string, unknown>).document = {
      body,
      getElementById: (id: string) => (id === "overlay-root" ? overlayRoot : id === "root" ? rootEl : null),
      querySelector: (sel: string) => (queryMatch && sel.includes(queryMatch) ? makeEl("match") : null),
    };
    (globalThis as Record<string, unknown>).window = {
      addEventListener: (type: string, handler: (event: unknown) => void, capture?: boolean) => {
        windowListeners.push({ type, handler, capture: Boolean(capture) });
      },
      removeEventListener: (type: string, handler: (event: unknown) => void, capture?: boolean) => {
        const index = windowListeners.findIndex(item => item.type === type && item.handler === handler && item.capture === Boolean(capture));
        if (index >= 0) windowListeners.splice(index, 1);
      },
    };
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(savedGlobals)) {
      if (value === undefined) delete (globalThis as Record<string, unknown>)[key];
      else (globalThis as Record<string, unknown>)[key] = value;
    }
  });

  it("mounts through react-native forwardRef Modal (never react-dom) and inserts portalHost right before #overlay-root once", async () => {
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(<DesktopDesignModalShell theme={theme} title="设计画布" onClose={() => undefined} fullscreen={false}>{createElement("Text", null, "body")}</DesktopDesignModalShell>);
    });
    expect(probe.modalProps).toEqual([{ visible: true, transparent: true, animationType: "none", onRequestClose: undefined }]);
    expect(probe.portalHost!.getAttribute("data-paseo-plugin-portal")).toBe("true");
    expect(probe.portalHost!.style).toMatchObject({ position: "fixed", inset: "0", zIndex: "1" });
    expect(body.children).toEqual([rootEl, probe.portalHost, overlayRoot]);
    expect(insertBeforeSpy).toHaveBeenCalledTimes(1);

    // Re-rendering (e.g. toggling fullscreen) must NOT re-insert portalHost, which would reload live iframes.
    await act(async () => {
      renderer.update(<DesktopDesignModalShell theme={theme} title="设计画布" onClose={() => undefined} fullscreen={true}>{createElement("Text", null, "body")}</DesktopDesignModalShell>);
    });
    expect(insertBeforeSpy).toHaveBeenCalledTimes(1);

    await act(async () => renderer.unmount());
    expect(windowListeners).toHaveLength(0);
  });

  it("lets focus in #overlay-root bypass RNModal's document-capture ModalFocusTrap while keeping background focus trapped", async () => {
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(createElement(WebOverlayPortal, null, createElement("View", null)));
    });
    const focusListener = windowListeners.find(item => item.type === "focus" && item.capture);
    expect(focusListener).toBeTruthy();

    const ElementCtor = (globalThis as Record<string, unknown>).Element as new () => object;
    const renameInput = makeEl("rename-input");
    Object.setPrototypeOf(renameInput, ElementCtor.prototype);
    overlayRoot.appendChild(renameInput);

    const stopOverlay = vi.fn();
    focusListener!.handler({ target: renameInput, stopPropagation: stopOverlay });
    expect(stopOverlay).toHaveBeenCalledTimes(1);

    // Background composer input inside #root must NOT be exempted from focus trapping.
    const composerInput = makeEl("composer-input");
    Object.setPrototypeOf(composerInput, ElementCtor.prototype);
    rootEl.appendChild(composerInput);
    const stopRoot = vi.fn();
    focusListener!.handler({ target: composerInput, stopPropagation: stopRoot });
    expect(stopRoot).not.toHaveBeenCalled();

    // Focus inside the modal's own portalHost passes through untouched.
    const stopInside = vi.fn();
    focusListener!.handler({ target: probe.anchorNode, stopPropagation: stopInside });
    expect(stopInside).not.toHaveBeenCalled();

    await act(async () => renderer.unmount());
  });

  it("yields Escape to child layers (bubble phase / defaultPrevented) and active Paseo #overlay-root dialogs instead of closing the underlying modal", async () => {
    const onClose = vi.fn();
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(<DesktopDesignModalShell theme={theme} title="设计画布" onClose={onClose}>{createElement("View", null)}</DesktopDesignModalShell>);
    });
    const keyListener = windowListeners.find(item => item.type === "keydown" && !item.capture);
    expect(keyListener).toBeTruthy();

    const childConsumedEvent = { key: "Escape", defaultPrevented: true, preventDefault: vi.fn(), stopPropagation: vi.fn(), stopImmediatePropagation: vi.fn() };
    keyListener!.handler(childConsumedEvent);
    expect(onClose).not.toHaveBeenCalled();
    expect(childConsumedEvent.preventDefault).not.toHaveBeenCalled();

    queryMatch = "#overlay-root [role=\"dialog\"]";
    const blockedEvent = { key: "Escape", defaultPrevented: false, preventDefault: vi.fn(), stopPropagation: vi.fn(), stopImmediatePropagation: vi.fn() };
    keyListener!.handler(blockedEvent);
    expect(onClose).not.toHaveBeenCalled();
    expect(blockedEvent.preventDefault).not.toHaveBeenCalled();

    queryMatch = null;
    const closeEvent = { key: "Escape", defaultPrevented: false, preventDefault: vi.fn(), stopPropagation: vi.fn(), stopImmediatePropagation: vi.fn() };
    keyListener!.handler(closeEvent);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(closeEvent.preventDefault).toHaveBeenCalledTimes(1);
    expect(closeEvent.stopPropagation).toHaveBeenCalledTimes(1);
    expect(closeEvent.stopImmediatePropagation).toHaveBeenCalledTimes(1);

    await act(async () => renderer.unmount());
  });

  it("passes nodes through unchanged on native platforms", () => {
    probe.os = "ios";
    const child = createElement("View", { testID: "native" });
    expect(portal(child)).toBe(child);
  });
});
