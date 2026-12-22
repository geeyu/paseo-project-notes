import { PROTOCOL_MARK, RUNTIME_REV } from "../../../shared/canvas/runtime-constants";

export interface RectBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface LinkDestination {
  el: Element;
  key: string;
  label: string;
  message: { type: "navigate"; file: string } | { type: "navigate"; artboard: string };
}

export function postRuntime(message: Record<string, unknown>): void {
  message.mark = PROTOCOL_MARK;
  try {
    window.parent.postMessage(message, "*");
  } catch {
    // Detached frame.
  }
}

export function clamp(value: number, min: number, max: number): number {
  return value < min ? min : value > max ? max : value;
}

export function clipText(text: string | null | undefined, max: number): string {
  const flat = String(text || "").replace(/\s+/g, " ").trim();
  return flat.length > max ? flat.slice(0, max) : flat;
}

export function viewRect(el: Element): RectBox {
  const r = el.getBoundingClientRect();
  return { x: r.left, y: r.top, width: r.width, height: r.height };
}

export function cssPath(el: Element): string {
  const parts: string[] = [];
  let node: Element | null = el;
  while (node && node.nodeType === 1 && node !== document.body && node !== document.documentElement) {
    if (node.id && document.querySelectorAll(`#${CSS.escape(node.id)}`).length === 1) {
      parts.unshift(`#${CSS.escape(node.id)}`);
      return parts.join(" > ");
    }
    const tag = node.tagName.toLowerCase();
    let index = 1;
    let sibling = node.previousElementSibling;
    while (sibling) {
      if (sibling.tagName === node.tagName) index++;
      sibling = sibling.previousElementSibling;
    }
    parts.unshift(`${tag}:nth-of-type(${index})`);
    node = node.parentElement;
  }
  parts.unshift("body");
  return parts.join(" > ");
}

/**
 * Resolves where a click on `el` navigates (`data-dc-link` or `a[href]` to an artboard `.html` or id).
 * Form controls keep their own clicks.
 */
export function parseLinkTarget(el: EventTarget | null, isOurs: (node: Node | null) => boolean): LinkDestination | null {
  if (!(el instanceof Element) || isOurs(el)) return null;
  if (el.closest("input,textarea,select,option,[contenteditable]")) return null;
  const link = el.closest("[data-dc-link],a[href]");
  if (!link || !link.isConnected) return null;
  const dcLink = link.getAttribute("data-dc-link");
  const destination = dcLink === null ? link.getAttribute("href") || "" : dcLink;
  const file = /^(?:\.\/)?([A-Za-z0-9][A-Za-z0-9._-]*\.html)(?:[?#].*)?$/.exec(destination);
  if (file?.[1]) {
    return { el: link, key: `file:${file[1]}`, label: file[1], message: { type: "navigate", file: file[1] } };
  }
  if (dcLink === null) return null;
  const artboard = /^[a-z0-9][a-z0-9-]{0,62}$/.exec(dcLink.trim());
  if (!artboard?.[0]) return null;
  return { el: link, key: `board:${artboard[0]}`, label: artboard[0], message: { type: "navigate", artboard: artboard[0] } };
}

/**
 * Handles a click passed through to the page while Cmd/Ctrl is held in Annotate mode:
 * - Inter-artboard links (`data-dc-link` / `*.html`) jump inside the canvas without leaving Annotate mode.
 * - Other `<a href>` links suppress the browser's Cmd/Ctrl+Click new-tab navigation on `about:srcdoc`
 *   (and apply `#hash` in-place) without stopping propagation, so prototype click handlers still run.
 */
export function handleInteractClick(event: MouseEvent, isOurs: (node: Node | null) => boolean): void {
  const jump = parseLinkTarget(event.target, isOurs);
  if (jump) {
    event.preventDefault();
    postRuntime(jump.message);
    return;
  }
  const anchor = event.target instanceof Element ? event.target.closest("a[href]") : null;
  if (!anchor || isOurs(anchor)) return;
  const href = (anchor.getAttribute("href") || "").trim();
  if (!href) return;
  event.preventDefault();
  if (href.startsWith("#") && href.length > 1) {
    try { location.hash = href; } catch { /* ignore */ }
  }
}

export interface HandshakeState {
  hostRev: number;
  hostCaps: string[];
}

export function createHandshake(caps: readonly string[]): {
  state: HandshakeState;
  onWelcome: (message: Record<string, unknown>) => void;
  sendHello: () => void;
} {
  const state: HandshakeState = { hostRev: 0, hostCaps: [] };
  return {
    state,
    onWelcome(message) {
      state.hostRev = typeof message.rev === "number" && message.rev >= 1 ? message.rev : 1;
      state.hostCaps = Array.isArray(message.caps)
        ? message.caps.filter((name): name is string => typeof name === "string")
        : [];
    },
    sendHello() {
      postRuntime({ type: "hello", rev: RUNTIME_REV, caps: [...caps] });
      setTimeout(() => {
        if (state.hostRev === 0) {
          state.hostRev = 1;
          state.hostCaps = [];
        }
      }, 300);
    },
  };
}
