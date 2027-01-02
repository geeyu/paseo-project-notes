import { useEffect, useRef } from "react";
import { Platform } from "react-native";

export const KEY_SCOPE_PRIORITY = {
  BASE: 0,
  PANEL: 10,
  DRAWER: 20,
  MODAL: 30,
  SUB_MODAL: 35,
  PRESENT: 40,
  POPOVER: 50,
  CONFIRM: 60,
} as const;

export interface KeyScopeEvent {
  key: string;
  code: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  isComposing: boolean;
  targetIsEditable: boolean;
  preventDefault(): void;
  stopPropagation(): void;
  /** Optional raw repeat flag for keydown handlers. */
  readonly repeat?: boolean;
  /** Optional hint that the event target or focused element is an interactive button/link/tab/menuitem. */
  readonly targetIsInteractive?: boolean;
}

export type KeyScopeHandler = (event: KeyScopeEvent) => boolean | void;

interface ScopeEntry {
  id: number;
  priority: number;
  order: number;
  handlerRef: { current: KeyScopeHandler };
}

interface KeyScopeRegistry {
  nextId: number;
  nextOrder: number;
  scopes: ScopeEntry[];
  attachedWindow: Window | null;
  listener: ((event: KeyboardEvent) => void) | null;
}

const REGISTRY_SLOT = "__paseoProjectNotesKeyScopeV1";

const HOST_OVERLAY_ROOT_SELECTOR = [
  '#overlay-root [role="dialog"]',
  '#overlay-root [aria-modal="true"]',
  '#overlay-root [role="menu"]',
  '#overlay-root [role="listbox"]',
].join(", ");

const PLUGIN_PORTAL_SELECTOR = '[data-paseo-plugin-portal="true"]';
const EDITABLE_CLOSEST_SELECTOR = '.xterm, [contenteditable="true"], [contenteditable=""], [contenteditable="plaintext-only"]';
const INTERACTIVE_TAG_RE = /^(BUTTON|A|SELECT)$/i;
const INTERACTIVE_ROLE_RE = /^(button|link|menuitem|tab|checkbox|switch)$/i;
const INTERACTIVE_SELECTOR = 'button, a, select, [role="button"], [role="link"], [role="menuitem"], [role="tab"], [role="checkbox"], [role="switch"]';

function getRegistry(): KeyScopeRegistry {
  const g = globalThis as typeof globalThis & { [REGISTRY_SLOT]?: KeyScopeRegistry };
  if (!g[REGISTRY_SLOT]) {
    g[REGISTRY_SLOT] = {
      nextId: 1,
      nextOrder: 1,
      scopes: [],
      attachedWindow: null,
      listener: null,
    };
  }
  return g[REGISTRY_SLOT]!;
}

function isWebKeydownCapable(): boolean {
  if (Platform?.OS !== "web") return false;
  if (typeof navigator !== "undefined" && (navigator as { product?: string }).product === "ReactNative") return false;
  return typeof window !== "undefined" && typeof window.addEventListener === "function";
}

function isEditableNode(target: unknown): boolean {
  if (!target || typeof target !== "object") return false;
  const el = target as {
    tagName?: unknown;
    isContentEditable?: unknown;
    getAttribute?: (name: string) => string | null;
    closest?: (selector: string) => unknown;
  };
  if (typeof el.tagName === "string" && /^(INPUT|TEXTAREA|SELECT)$/i.test(el.tagName)) return true;
  if (el.isContentEditable === true) return true;
  if (typeof el.getAttribute === "function") {
    const attr = el.getAttribute("contenteditable");
    if (attr === "" || attr === "true" || attr === "plaintext-only") return true;
  }
  if (typeof el.closest === "function") {
    try {
      if (el.closest(EDITABLE_CLOSEST_SELECTOR)) return true;
    } catch {
      // Ignore malformed host shims.
    }
  }
  return false;
}

function isInteractiveNode(target: unknown): boolean {
  if (!target || typeof target !== "object") return false;
  const el = target as {
    tagName?: unknown;
    role?: unknown;
    getAttribute?: (name: string) => string | null;
    closest?: (selector: string) => unknown;
  };
  if (typeof el.tagName === "string" && INTERACTIVE_TAG_RE.test(el.tagName)) return true;
  if (typeof el.role === "string" && INTERACTIVE_ROLE_RE.test(el.role)) return true;
  if (typeof el.getAttribute === "function") {
    const role = el.getAttribute("role");
    if (typeof role === "string" && INTERACTIVE_ROLE_RE.test(role)) return true;
  }
  if (typeof el.closest === "function") {
    try {
      if (el.closest(INTERACTIVE_SELECTOR)) return true;
    } catch {
      // Ignore malformed host shims.
    }
  }
  return false;
}

function isVisibleNode(el: unknown): boolean {
  if (!el || typeof el !== "object") return false;
  const node = el as {
    hidden?: unknown;
    getAttribute?: (name: string) => string | null;
    style?: { display?: unknown; visibility?: unknown };
  };
  if (node.hidden === true) return false;
  if (typeof node.getAttribute === "function") {
    if (node.getAttribute("aria-hidden") === "true") return false;
    if (node.getAttribute("hidden") !== null) return false;
  }
  if (node.style && (node.style.display === "none" || node.style.visibility === "hidden")) return false;
  return true;
}

function hasVisibleSelectorMatch(selector: string): boolean {
  if (typeof document === "undefined") return false;
  try {
    if (typeof document.querySelectorAll === "function") {
      const list = document.querySelectorAll(selector);
      for (const el of Array.from(list)) {
        if (isVisibleNode(el)) return true;
      }
      return false;
    }
    if (typeof document.querySelector === "function") {
      const match = document.querySelector(selector);
      return Boolean(match && isVisibleNode(match));
    }
  } catch {
    // Ignore synthetic DOM errors in minimal test environments.
  }
  return false;
}

function dispatchKeydown(rawEvent: KeyboardEvent): void {
  if (rawEvent.defaultPrevented) return;
  const key = rawEvent.key ?? "";
  const isComposing = Boolean(rawEvent.isComposing || rawEvent.keyCode === 229);
  if (isComposing && key !== "Escape") return;
  // Let Paseo host-level overlays inside #overlay-root (Command Center, host Modals/menus) handle keys first.
  if (hasVisibleSelectorMatch(HOST_OVERLAY_ROOT_SELECTOR)) return;

  const reg = getRegistry();
  if (reg.scopes.length === 0) return;

  const activeEl = typeof document !== "undefined" ? document.activeElement : null;
  const targetIsEditable = isEditableNode(rawEvent.target)
    || Boolean(activeEl && activeEl !== rawEvent.target && isEditableNode(activeEl));
  const targetIsInteractive = isInteractiveNode(rawEvent.target)
    || Boolean(activeEl && activeEl !== rawEvent.target && isInteractiveNode(activeEl));

  const scopeEvent: KeyScopeEvent = {
    key,
    code: rawEvent.code ?? "",
    metaKey: Boolean(rawEvent.metaKey),
    ctrlKey: Boolean(rawEvent.ctrlKey),
    altKey: Boolean(rawEvent.altKey),
    shiftKey: Boolean(rawEvent.shiftKey),
    isComposing,
    targetIsEditable,
    repeat: Boolean(rawEvent.repeat),
    targetIsInteractive,
    preventDefault() {
      rawEvent.preventDefault?.();
    },
    stopPropagation() {
      rawEvent.stopPropagation?.();
      rawEvent.stopImmediatePropagation?.();
    },
  };

  // Ordered by (priority DESC, registrationOrder DESC) — LIFO within each priority tier.
  const ordered = [...reg.scopes].sort((a, b) => (b.priority - a.priority) || (b.order - a.order));
  const hasModalOrHigherScope = ordered.some(entry => entry.priority >= KEY_SCOPE_PRIORITY.MODAL);
  let externalPortalChecked = false;
  let externalPortalOpen = false;

  for (const entry of ordered) {
    // BASE shortcuts must not fire behind an open modal scope or a mounted sibling plugin portal.
    if (entry.priority <= KEY_SCOPE_PRIORITY.BASE) {
      if (hasModalOrHigherScope) break;
      if (!externalPortalChecked) {
        externalPortalChecked = true;
        externalPortalOpen = hasVisibleSelectorMatch(PLUGIN_PORTAL_SELECTOR);
      }
      if (externalPortalOpen) break;
    }
    const consumed = entry.handlerRef.current(scopeEvent);
    if (consumed === true) {
      return;
    }
  }
}

function syncGlobalListener(): void {
  const reg = getRegistry();
  const shouldAttach = reg.scopes.length > 0 && isWebKeydownCapable();

  if (!shouldAttach) {
    if (reg.attachedWindow && reg.listener) {
      try {
        reg.attachedWindow.removeEventListener("keydown", reg.listener, false);
      } catch {
        // Ignore teardown errors against stale test windows.
      }
    }
    reg.attachedWindow = null;
    reg.listener = null;
    return;
  }

  const currentWindow = window;
  if (reg.attachedWindow === currentWindow && reg.listener) return;

  if (reg.attachedWindow && reg.listener) {
    try {
      reg.attachedWindow.removeEventListener("keydown", reg.listener, false);
    } catch {
      // Ignore teardown errors against stale test windows.
    }
  }
  reg.attachedWindow = currentWindow;
  reg.listener = dispatchKeydown;
  currentWindow.addEventListener("keydown", dispatchKeydown, false);
}

/** Imperatively registers a keyboard scope in the shared LIFO priority stack. */
export function registerKeyScope(priority: number, handler: KeyScopeHandler): () => void {
  const reg = getRegistry();
  const entry: ScopeEntry = {
    id: reg.nextId++,
    priority,
    order: reg.nextOrder++,
    handlerRef: { current: handler },
  };
  reg.scopes.push(entry);
  syncGlobalListener();

  let active = true;
  return () => {
    if (!active) return;
    active = false;
    const idx = reg.scopes.findIndex(item => item.id === entry.id);
    if (idx >= 0) reg.scopes.splice(idx, 1);
    syncGlobalListener();
  };
}

/**
 * Registers a keyboard scope ordered by `(priority DESC, registrationOrder DESC)` on a single
 * global web `keydown` listener (no-op on native). Returning `true` consumes the event and stops lower scopes.
 */
export function useKeyScope(priority: number, handler: KeyScopeHandler, enabled = true): void {
  const handlerRef = useRef<KeyScopeHandler>(handler);
  handlerRef.current = handler;

  useEffect(() => {
    if (!enabled || !isWebKeydownCapable()) return;
    const reg = getRegistry();
    const entry: ScopeEntry = {
      id: reg.nextId++,
      priority,
      order: reg.nextOrder++,
      handlerRef,
    };
    reg.scopes.push(entry);
    syncGlobalListener();
    return () => {
      const idx = reg.scopes.findIndex(item => item.id === entry.id);
      if (idx >= 0) reg.scopes.splice(idx, 1);
      syncGlobalListener();
    };
  }, [priority, enabled]);
}

/** Resets all registered key scopes and detaches any active window listener (for test cleanup). */
export function resetKeyScopes(): void {
  const reg = getRegistry();
  reg.scopes.length = 0;
  syncGlobalListener();
}

/** Returns current active scope count (diagnostic/testing helper). */
export function activeKeyScopeCount(): number {
  return getRegistry().scopes.length;
}
