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

const SVG_NS = "http://www.w3.org/2000/svg";
const LAYOUT_CONTAINERS = new Set([
  "html", "body", "main", "section", "article", "nav", "header", "footer", "aside",
  "form", "table", "thead", "tbody", "tfoot", "ul", "ol", "dl", "figure", "fieldset", "dialog",
]);
const INTERACTIVE_CONTROL_SELECTOR = 'button, a, label, summary, [role="button"], [role="tab"], [role="menuitem"], [role="option"]';
const SVG_SHAPE_TAGS = new Set(["rect", "polygon", "circle", "ellipse", "path"]);
const SVG_TEXT_CHILD_TAGS = new Set(["tspan", "textpath"]);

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

/**
 * Normalizes an EventTarget (including iOS WKWebView `#text` nodes or VM test fakes) to its nearest Element.
 */
export function asElement(target: EventTarget | null): Element | null {
  if (!target || typeof target !== "object") return null;
  if (typeof Element !== "undefined" && target instanceof Element) return target;
  const candidate = target as { nodeType?: unknown; tagName?: unknown; parentElement?: Element | null };
  if (candidate.nodeType === 1 || typeof candidate.tagName === "string") {
    return target as unknown as Element;
  }
  if (typeof candidate.parentElement !== "undefined" && candidate.parentElement && candidate.parentElement !== (target as unknown)) {
    return asElement(candidate.parentElement);
  }
  return null;
}

function isSvgElement(el: Element): boolean {
  return el.namespaceURI === SVG_NS;
}

function boxSize(el: Element): { width: number; height: number } {
  const r = el.getBoundingClientRect();
  return { width: Math.max(0, r.width), height: Math.max(0, r.height) };
}

function hasUniqueDcId(el: Element): string | null {
  const id = el.getAttribute("data-dc-id");
  if (!id || id.length > 120) return null;
  try {
    return document.querySelectorAll(`[data-dc-id="${CSS.escape(id)}"]`).length === 1 ? id : null;
  } catch {
    return null;
  }
}

/**
 * Resolves a clicked/hovered DOM or SVG node into the most precise reviewable target:
 * - Never blindly escalates to huge layout wrappers (`<main>`, `<section>`, diagram `<div data-dc-id>`)
 *   just because an ancestor carries `data-dc-id`.
 * - Normalizes tiny sub-parts: `<tspan>` -> `<text>`, tiny icon `<svg>` (<=48px) -> icon/button,
 *   and children inside compact interactive controls (`<button>`, `<a>`, `<label>`, etc.) -> control.
 * - Snaps to a compact non-layout `[data-dc-id]` component only when closely wrapping (<=2 levels,
 *   <=320x120 and area <=32,000px²), or when `preferNamed` (Alt key) is explicitly requested.
 */
export function resolveCommentTarget(
  raw: EventTarget | null,
  isOurs: (node: Node | null) => boolean,
  preferNamed = false,
): Element | null {
  const start = asElement(raw);
  if (!start || isOurs(start) || start === document.documentElement) return null;

  if (preferNamed) {
    const named = start.closest("[data-dc-id]");
    if (named && named !== document.documentElement && !isOurs(named)) return named;
    return start;
  }

  let current: Element = start;
  const rawTag = current.tagName.toLowerCase();

  // 1. SVG text sub-elements (<tspan>, <textPath>) belong to their parent <text>.
  if (isSvgElement(current) && SVG_TEXT_CHILD_TAGS.has(rawTag)) {
    const parentText = current.closest("text");
    if (parentText && !isOurs(parentText)) current = parentText;
  }

  // 2. Inside an <svg>: tiny icon SVGs collapse to the icon (and then any wrapping control),
  //    while diagram SVGs (>48px) stay precise on the exact node/text/shape under the pointer.
  const ownerSvg = isSvgElement(current) ? current.closest("svg") : null;
  if (ownerSvg && !isOurs(ownerSvg)) {
    const svgBox = boxSize(ownerSvg);
    const isSmallIcon = svgBox.width > 0 && svgBox.height > 0 && svgBox.width <= 48 && svgBox.height <= 48;
    if (isSmallIcon) {
      current = ownerSvg;
    } else {
      // Compact named <g data-dc-id="..."> node group inside a diagram SVG is a single diagram node.
      const namedGroup = current.closest("g[data-dc-id]");
      if (namedGroup && ownerSvg.contains(namedGroup) && !isOurs(namedGroup)) {
        const gBox = boxSize(namedGroup);
        if (gBox.width > 0 && gBox.height > 0 && gBox.width <= 340 && gBox.height <= 180) {
          return namedGroup;
        }
      }
      return current;
    }
  }

  // 3. Compact interactive controls (<button>, <a>, <label>, tabs) absorb inner icon/span clicks.
  const control = current.closest(INTERACTIVE_CONTROL_SELECTOR);
  if (control && control !== document.documentElement && control !== document.body && !isOurs(control)) {
    const cBox = boxSize(control);
    if (cBox.width <= 480 && cBox.height <= 140) {
      return control;
    }
  }

  // 4. Only snap to a nearby [data-dc-id] when it is itself a small atomic component, never a big container.
  let ancestor: Element | null = current;
  for (let depth = 0; ancestor && depth <= 2; depth += 1, ancestor = ancestor.parentElement) {
    if (ancestor === document.body || ancestor === document.documentElement || isOurs(ancestor)) break;
    if (!ancestor.hasAttribute("data-dc-id")) continue;
    if (depth === 0) return ancestor;
    const tag = ancestor.tagName.toLowerCase();
    if (LAYOUT_CONTAINERS.has(tag)) break;
    const aBox = boxSize(ancestor);
    if (aBox.width > 0 && aBox.height > 0 && aBox.width <= 320 && aBox.height <= 120 && aBox.width * aBox.height <= 32_000) {
      return ancestor;
    }
    break;
  }

  return current;
}

/**
 * Extracts readable text for a picked element. For SVG shapes (`<rect>`, `<polygon>`, `<circle>`,
 * `<ellipse>`, `<path>`) whose own `textContent` is empty because SVG labels live in sibling `<text>`
 * elements, gathers sibling `<text>` nodes whose bounding-box centers fall inside the shape.
 */
export function extractElementText(el: Element, max = 200): string {
  const direct = clipText((el as HTMLElement).innerText || el.textContent, max);
  if (direct) return direct;

  if (!isSvgElement(el) || !SVG_SHAPE_TAGS.has(el.tagName.toLowerCase())) return "";
  const svg = el.closest("svg");
  if (!svg) return "";
  const box = el.getBoundingClientRect();
  if (box.width < 14 || box.height < 12) return "";

  const hits: Array<{ top: number; left: number; text: string }> = [];
  const texts = svg.querySelectorAll("text");
  for (let i = 0; i < texts.length; i += 1) {
    const node = texts[i]!;
    const label = clipText(node.textContent, 120);
    if (!label) continue;
    const r = node.getBoundingClientRect();
    if (r.width <= 0 && r.height <= 0) continue;
    const cx = r.left + r.width / 2;
    const cy = r.top + r.height / 2;
    if (cx >= box.left - 2 && cx <= box.right + 2 && cy >= box.top - 2 && cy <= box.bottom + 2) {
      hits.push({ top: r.top, left: r.left, text: label });
    }
  }
  if (!hits.length) return "";
  hits.sort((a, b) => Math.round(a.top / 8) - Math.round(b.top / 8) || a.left - b.left);
  return clipText(hits.map((item) => item.text).join(" · "), max);
}

/**
 * Builds an ordered expansion chain starting at `start` up to its meaningful enclosing containers.
 * For flat SVG diagrams where `<text>` and card `<rect>` are siblings inside `<svg>`, inserts visually
 * enclosing SVG shapes (smallest enclosing area first, e.g. node box -> swimlane) before stepping to `<svg>`.
 */
export function buildSelectionChain(start: Element, isOurs: (node: Node | null) => boolean): Element[] {
  const chain: Element[] = [start];
  const seen = new Set<Element>([start]);

  const rectSimilar = (a: DOMRect, b: DOMRect): boolean =>
    Math.abs(a.left - b.left) < 4 &&
    Math.abs(a.top - b.top) < 4 &&
    Math.abs(a.width - b.width) < 6 &&
    Math.abs(a.height - b.height) < 6;

  const pushIfDistinct = (candidate: Element): void => {
    if (seen.has(candidate) || isOurs(candidate) || candidate === document.documentElement || candidate === document.body) return;
    const prev = chain[chain.length - 1]!;
    const prevRect = prev.getBoundingClientRect();
    const nextRect = candidate.getBoundingClientRect();
    if (nextRect.width <= 0 || nextRect.height <= 0) return;
    // Keep same-size ancestor only if it introduces a named data-dc-id that prev lacks.
    if (rectSimilar(prevRect, nextRect) && (!candidate.hasAttribute("data-dc-id") || prev.hasAttribute("data-dc-id"))) {
      seen.add(candidate);
      return;
    }
    seen.add(candidate);
    chain.push(candidate);
  };

  if (isSvgElement(start) && start.tagName.toLowerCase() !== "svg") {
    const svg = start.closest("svg");
    if (svg) {
      const base = start.getBoundingClientRect();
      const baseArea = Math.max(1, base.width * base.height);
      const enclosing: Array<{ el: Element; area: number }> = [];
      const shapes = svg.querySelectorAll("rect, polygon, circle, ellipse");
      for (let i = 0; i < shapes.length; i += 1) {
        const shape = shapes[i]!;
        if (shape === start || seen.has(shape)) continue;
        const r = shape.getBoundingClientRect();
        const area = r.width * r.height;
        if (area <= baseArea * 1.15) continue;
        if (
          r.left <= base.left + 4 &&
          r.top <= base.top + 4 &&
          r.right >= base.right - 4 &&
          r.bottom >= base.bottom - 4
        ) {
          enclosing.push({ el: shape, area });
        }
      }
      enclosing.sort((a, b) => a.area - b.area);
      for (const item of enclosing) pushIfDistinct(item.el);
    }
  }

  for (let up = start.parentElement; up && up !== document.body && up !== document.documentElement; up = up.parentElement) {
    pushIfDistinct(up);
  }
  return chain;
}

/**
 * Collects readable text inside a freeform viewport rectangle (both HTML leaves and SVG `<text>`).
 */
export function extractRegionText(viewBox: RectBox, isOurs: (node: Node | null) => boolean, max = 200): string {
  const right = viewBox.x + viewBox.width;
  const bottom = viewBox.y + viewBox.height;
  const hits: Array<{ top: number; left: number; text: string }> = [];
  const seenText = new Set<string>();

  const intersects = (r: DOMRect): boolean =>
    r.width > 0 &&
    r.height > 0 &&
    r.right >= viewBox.x &&
    r.left <= right &&
    r.bottom >= viewBox.y &&
    r.top <= bottom;

  const pushHit = (r: DOMRect, rawText: string | null | undefined): void => {
    const text = clipText(rawText, 120);
    if (!text || seenText.has(text)) return;
    seenText.add(text);
    hits.push({ top: r.top, left: r.left, text });
  };

  // 1. SVG <text> elements intersecting the box.
  const svgTexts = document.querySelectorAll("svg text");
  for (let i = 0; i < svgTexts.length; i += 1) {
    const node = svgTexts[i]!;
    if (isOurs(node)) continue;
    const r = node.getBoundingClientRect();
    if (intersects(r)) pushHit(r, node.textContent);
  }

  // 2. HTML visible text nodes intersecting the box.
  if (document.body && typeof document.createTreeWalker === "function") {
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const parent = node.parentElement;
      if (!parent || isOurs(parent) || isSvgElement(parent)) continue;
      const tag = parent.tagName.toLowerCase();
      if (tag === "script" || tag === "style" || tag === "noscript") continue;
      const text = clipText(node.nodeValue, 120);
      if (!text) continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      const r = range.getBoundingClientRect();
      if (intersects(r)) pushHit(r, text);
    }
  }

  if (!hits.length) return "";
  hits.sort((a, b) => Math.round(a.top / 10) - Math.round(b.top / 10) || a.left - b.left);
  return clipText(hits.map((item) => item.text).join(" · "), max);
}

/**
 * Computes a compact, stable CSS selector for `el`. Stops early at the nearest unique `#id` or
 * unique `[data-dc-id="..."]` ancestor so both DOM pin lookup and AI comment prompts carry the
 * named module context alongside the exact child path.
 */
export function cssPath(el: Element): string {
  const parts: string[] = [];
  let node: Element | null = el;
  while (node && node.nodeType === 1 && node !== document.body && node !== document.documentElement) {
    const uniqueDcId = hasUniqueDcId(node);
    if (uniqueDcId) {
      parts.unshift(`[data-dc-id="${CSS.escape(uniqueDcId)}"]`);
      return parts.join(" > ");
    }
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
  const node = asElement(el);
  if (!node || isOurs(node)) return null;
  if (typeof node.closest !== "function") return null;
  if (node.closest('input,textarea,select,option,[contenteditable]:not([contenteditable="false"])')) return null;
  const link = node.closest("[data-dc-link],a[href]");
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
  const targetEl = asElement(event.target);
  const anchor = targetEl && typeof targetEl.closest === "function" ? targetEl.closest("a[href]") : null;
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

interface DcStateHandle {
  __applyHost?: (next: Record<string, unknown>) => void;
}

/**
 * Live motion inspector + cross-board state sync controller shared by desktop and mobile runtimes.
 * Scales WAAPI animations, CSS transitions/keyframes (via `animationstart`/`transitionrun` + `--dc-motion-scale`),
 * simulates `prefers-reduced-motion` (CSS override + live `window.matchMedia` toggle), and replays entrance choreography.
 */
export function createMotionStateController(): {
  applyMotion: (cmd: { speed?: unknown; reduced?: unknown; replay?: unknown }) => void;
  syncState: (next: unknown) => void;
} {
  let speed = 1;
  let reduced = false;
  let animatePatched = false;
  const REDUCED_STYLE_ID = "__dc_reduced_motion_style";

  const applyPlaybackRate = (anim: Animation) => {
    try {
      if (reduced) {
        if (anim.playState === "running") anim.finish();
        return;
      }
      if (anim.playbackRate !== speed) anim.playbackRate = speed;
    } catch {
      /* ignore finished/immutable animations */
    }
  };

  const applyAllAnimations = () => {
    if (typeof document.getAnimations !== "function") return;
    try {
      const list = document.getAnimations();
      for (let i = 0; i < list.length; i += 1) applyPlaybackRate(list[i]!);
    } catch {
      /* ignore */
    }
  };

  const patchAnimate = () => {
    if (animatePatched || typeof Element === "undefined" || typeof Element.prototype.animate !== "function") return;
    animatePatched = true;
    const orig = Element.prototype.animate;
    Element.prototype.animate = function patchedAnimate(this: Element, ...args: Parameters<Element["animate"]>): Animation {
      const anim = orig.apply(this, args);
      if (reduced) {
        try { anim.finish(); } catch { /* ignore */ }
      } else if (speed !== 1) {
        try { anim.playbackRate = speed; } catch { /* ignore */ }
      }
      return anim;
    };
  };

  const syncReducedStyle = () => {
    const root = document.documentElement;
    if (root) {
      root.style.setProperty("--dc-motion-scale", reduced ? "0" : String(speed > 0 ? 1 / speed : 1));
      if (reduced) root.setAttribute("data-dc-reduced-motion", "true");
      else root.removeAttribute("data-dc-reduced-motion");
    }
    const existing = document.getElementById(REDUCED_STYLE_ID);
    if (reduced) {
      if (!existing) {
        const st = document.createElement("style");
        st.id = REDUCED_STYLE_ID;
        st.textContent =
          "*,*::before,*::after{animation-duration:0.01ms!important;animation-iteration-count:1!important;transition-duration:0.01ms!important;scroll-behavior:auto!important;}";
        (document.head || document.documentElement).appendChild(st);
      }
    } else if (existing) {
      existing.remove();
    }
    const setter = (window as unknown as { __dcSetReducedMotion?: (v: boolean) => void }).__dcSetReducedMotion;
    if (typeof setter === "function") {
      try { setter(reduced); } catch { /* ignore */ }
    }
    try {
      window.dispatchEvent(new CustomEvent("dc:reduced-motion", { detail: { reduced } }));
    } catch { /* ignore */ }
  };

  const replayAnimations = () => {
    if (typeof document.getAnimations === "function") {
      try {
        for (const anim of document.getAnimations()) {
          try {
            anim.cancel();
            anim.play();
            applyPlaybackRate(anim);
          } catch { /* ignore */ }
        }
      } catch { /* ignore */ }
    }
    try {
      window.dispatchEvent(new CustomEvent("dc:replay", { detail: { speed, reduced } }));
    } catch { /* ignore */ }
  };

  const onAnimEvent = () => {
    if (speed !== 1 || reduced) applyAllAnimations();
  };
  document.addEventListener("animationstart", onAnimEvent, true);
  document.addEventListener("transitionrun", onAnimEvent, true);
  patchAnimate();

  const init = (window as unknown as { __DC_INITIAL_MOTION__?: { speed?: unknown; reduced?: unknown } }).__DC_INITIAL_MOTION__;
  if (init && typeof init === "object") {
    if (typeof init.speed === "number" && Number.isFinite(init.speed) && init.speed > 0) speed = init.speed;
    if (init.reduced === true) reduced = true;
    syncReducedStyle();
    if (speed !== 1 || reduced) {
      if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", applyAllAnimations, { once: true });
      else applyAllAnimations();
    }
  }

  return {
    applyMotion(cmd) {
      if (typeof cmd.speed === "number" && Number.isFinite(cmd.speed) && cmd.speed > 0) {
        speed = clamp(cmd.speed, 0.05, 4);
      }
      if (typeof cmd.reduced === "boolean") {
        reduced = cmd.reduced;
      }
      syncReducedStyle();
      applyAllAnimations();
      if (cmd.replay === true) replayAnimations();
    },
    syncState(next) {
      if (!next || typeof next !== "object" || Array.isArray(next)) return;
      const handle = (window as unknown as { __dcState?: DcStateHandle }).__dcState;
      if (handle && typeof handle.__applyHost === "function") {
        handle.__applyHost(next as Record<string, unknown>);
      }
    },
  };
}

// ---- Shared prototype ribbon cleanup & viewport-height neutralization ----------------------------

const SHELL_CLASS_RE = /\b(?:page|shell|app|wrapper|container|canvas|frame|layout|root|stage|deck|slide)\b/i;
const EXPLICIT_RIBBON_CLASS_RE = /\b(?:proto-ribbon|canvas-nav|artboard-nav|deck-nav|prototype-nav|page-tabs|slide-nav|doc-nav)\b/i;
// i18n-ignore
const EXPLICIT_RIBBON_ARIA_RE = /画布导航|原型导航|页面切换|页签导航|artboard\s*nav|page\s*switcher/i;
const EXPLICIT_RIBBON_ID_RE = /^(?:ribbon|proto-ribbon|canvas-nav|top-nav)$/i;
// i18n-ignore
const REPLAY_MOTION_TEXT_RE = /^(?:重播动效|重播动画|重新播放|replay\s*(?:motion|animation)?)$/i;

function isSubstantiveChild(el: Element, isOurs: (node: Node | null) => boolean): boolean {
  const tag = el.tagName;
  return tag !== "SCRIPT" && tag !== "STYLE" && tag !== "LINK" && tag !== "META" && tag !== "NOSCRIPT" && !isOurs(el);
}

function isProtoLinkItem(el: Element): boolean {
  if (el.hasAttribute("data-dc-link")) return true;
  if (el.tagName === "A") {
    const href = (el.getAttribute("href") || "").trim();
    if (href && !/^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(href) && /\.html?(?:[?#].*)?$/i.test(href)) {
      return true;
    }
  }
  return false;
}

function hasSequentialNumberedTabs(items: Element[], requireMajority: boolean): boolean {
  const nums = new Set<number>();
  let matched = 0;
  for (let i = 0; i < items.length; i += 1) {
    const text = (items[i]!.textContent || "").replace(/\s+/g, " ").trim();
    const m = /^0?([1-9])(?:[\s.、·:\-\u2013\u2014]|$)/.exec(text); // i18n-ignore
    if (!m) continue;
    const n = Number(m[1]);
    if (n >= 1 && n <= 9) {
      matched += 1;
      nums.add(n);
    }
  }
  if (matched < 3 || nums.size < 3) return false;
  if (requireMajority && matched / items.length < 0.65) return false;
  let consecutive = 0;
  for (let n = 1; n <= 8; n += 1) {
    if (nums.has(n) && nums.has(n + 1)) consecutive += 1;
  }
  return consecutive >= 2;
}

/** Detects redundant multi-page prototype switcher ribbons so desktop and mobile chrome never double navigation. */
export function isProtoRibbonElement(el: Element, isOurs: (node: Node | null) => boolean): boolean {
  if (!isSubstantiveChild(el, isOurs)) return false;
  const tag = el.tagName;
  const role = (el.getAttribute("role") || "").toLowerCase();
  const cls = typeof (el as HTMLElement).className === "string" ? (el as HTMLElement).className : "";
  const aria = el.getAttribute("aria-label") || "";
  const dcId = el.getAttribute("data-dc-id") || "";
  const explicit = EXPLICIT_RIBBON_CLASS_RE.test(cls) || EXPLICIT_RIBBON_ARIA_RE.test(aria) || EXPLICIT_RIBBON_ID_RE.test(dcId);
  const navLike = tag === "NAV" || tag === "HEADER" || role === "tablist" || explicit;
  if (!navLike) return false;
  if (!explicit && el.querySelector("input,select,textarea")) return false;
  const rect = el.getBoundingClientRect();
  if (!explicit && rect.height > 200) return false;

  // Always include every <button> so product headers with business actions are never misclassified.
  const items = Array.from(el.querySelectorAll('a, button, [role="tab"]')).filter((node) => !isOurs(node));
  if (items.length < 2) return false;

  let linkHits = 0;
  for (let i = 0; i < items.length; i += 1) {
    if (isProtoLinkItem(items[i]!)) linkHits += 1;
  }
  if (linkHits >= 2 && linkHits / items.length >= 0.65) return true;
  if (hasSequentialNumberedTabs(items, tag === "HEADER" && !explicit)) return true;
  return false;
}

function hideProtoNode(el: Element, isOurs: (node: Node | null) => boolean, touched?: Node[]): boolean {
  if (isOurs(el) || el.hasAttribute("data-dc-keep") || el.hasAttribute("data-dc-proto-hidden")) return false;
  const htmlEl = el as HTMLElement;
  const prev = htmlEl.style.getPropertyValue("display");
  const prevPrio = htmlEl.style.getPropertyPriority("display");
  htmlEl.setAttribute("data-dc-proto-hidden", "1");
  htmlEl.setAttribute("data-dc-proto-prev-display", prevPrio ? `${prev}|${prevPrio}` : prev);
  htmlEl.style.setProperty("display", "none", "important");
  touched?.push(el);
  return true;
}

function restoreProtoHiddenNodes(touched?: Node[]): boolean {
  const hidden = document.querySelectorAll("[data-dc-proto-hidden]");
  if (hidden.length === 0) return false;
  for (let i = 0; i < hidden.length; i += 1) {
    const htmlEl = hidden[i] as HTMLElement;
    const saved = htmlEl.getAttribute("data-dc-proto-prev-display") || "";
    htmlEl.removeAttribute("data-dc-proto-hidden");
    htmlEl.removeAttribute("data-dc-proto-prev-display");
    if (saved) {
      const [val, prio] = saved.split("|");
      htmlEl.style.setProperty("display", val || "", prio || "");
    } else {
      htmlEl.style.removeProperty("display");
    }
    touched?.push(htmlEl);
  }
  return true;
}

function isSingleShellContainer(el: Element, siblingCount: number): boolean {
  const tag = el.tagName;
  if (tag !== "DIV" && tag !== "MAIN" && tag !== "SECTION" && tag !== "ARTICLE") return false;
  if (siblingCount === 1) return true;
  const cls = typeof (el as HTMLElement).className === "string" ? (el as HTMLElement).className : "";
  return tag === "MAIN" || SHELL_CLASS_RE.test(cls);
}

function cleanTopHeaderRedundantControls(
  header: Element,
  isOurs: (node: Node | null) => boolean,
  touched?: Node[],
): boolean {
  let changed = false;
  const buttons = header.querySelectorAll("button");
  for (let i = 0; i < buttons.length; i += 1) {
    const btn = buttons[i]!;
    if (isOurs(btn) || btn.hasAttribute("data-dc-keep") || btn.hasAttribute("data-dc-proto-hidden")) continue;
    if (btn.closest("form")) continue;
    const text = (btn.textContent || "").replace(/\s+/g, " ").trim();
    const aria = (btn.getAttribute("aria-label") || "").trim();
    const title = (btn.getAttribute("title") || "").trim();
    const hasVisualChild = Boolean(btn.querySelector("svg,img,picture,canvas,i,span[class*='icon']"));
    if (!text && !aria && !title && !hasVisualChild && !btn.hasAttribute("data-dc-link")) {
      if (hideProtoNode(btn, isOurs, touched)) changed = true;
      continue;
    }
    if (text && REPLAY_MOTION_TEXT_RE.test(text) && !btn.hasAttribute("data-dc-link")) {
      if (hideProtoNode(btn, isOurs, touched)) changed = true;
    }
  }
  return changed;
}

/**
 * Hides (or restores when `options.hide === false`) redundant top-level prototype navigation ribbons
 * and isolated replay/empty controls inside top headers. Shared by desktop and mobile iframe runtimes.
 */
export function hideProtoRibbon(
  isOurs: (node: Node | null) => boolean,
  options?: { hide?: boolean; touched?: Node[] },
): boolean {
  if (!document.body) return false;
  const touched = options?.touched;
  if (options?.hide === false) {
    return restoreProtoHiddenNodes(touched);
  }
  let changed = false;
  const visited = new Set<Element>();

  const scanContainer = (container: Element, depth: number): void => {
    const children = Array.from(container.children).filter((child) => isSubstantiveChild(child, isOurs));
    const limit = Math.min(children.length, 3);
    for (let i = 0; i < limit; i += 1) {
      const el = children[i]!;
      if (visited.has(el)) continue;
      visited.add(el);
      if (isProtoRibbonElement(el, isOurs)) {
        if (hideProtoNode(el, isOurs, touched)) changed = true;
        continue;
      }
      if (el.tagName === "HEADER" || el.tagName === "NAV") {
        const nestedNavs = el.querySelectorAll('nav, [role="tablist"]');
        for (let j = 0; j < nestedNavs.length; j += 1) {
          const sub = nestedNavs[j]!;
          if (isProtoRibbonElement(sub, isOurs) && hideProtoNode(sub, isOurs, touched)) changed = true;
        }
        if (cleanTopHeaderRedundantControls(el, isOurs, touched)) changed = true;
      }
      if (depth < 3 && isSingleShellContainer(el, children.length)) {
        scanContainer(el, depth + 1);
      }
    }
  };

  scanContainer(document.body, 0);
  return changed;
}

function neutralizeRuleList(rules: CSSRuleList | null | undefined): void {
  if (!rules) return;
  for (let i = 0; i < rules.length; i += 1) {
    const rule = rules[i];
    if (!rule) continue;
    if ("style" in rule && (rule as CSSStyleRule).style) {
      const style = (rule as CSSStyleRule).style;
      const mh = style.getPropertyValue("min-height");
      if (mh && /\d(?:d|s|l)?vh\b/i.test(mh)) style.setProperty("min-height", "0px", style.getPropertyPriority("min-height"));
      const h = style.getPropertyValue("height");
      if (h && /^100(?:\.0+)?(?:d|s|l)?vh$/i.test(h.trim())) style.setProperty("height", "auto", style.getPropertyPriority("height"));
    }
    if ("cssRules" in rule && (rule as CSSGroupingRule).cssRules) {
      neutralizeRuleList((rule as CSSGroupingRule).cssRules);
    }
  }
}

/** Neutralizes `100vh`/`*vh` stylesheet and inline height rules so auto-sizing embeds never enter feedback loops. */
export function neutralizeVh(styleId = "__dc_native_vh_fix"): void {
  if (!document.body) return;
  if (!document.getElementById(styleId)) {
    const st = document.createElement("style");
    st.id = styleId;
    st.textContent = "html,body{height:auto!important;min-height:0!important;}";
    (document.head || document.documentElement).appendChild(st);
  }
  const sheets = document.styleSheets || [];
  for (let i = 0; i < sheets.length; i += 1) {
    try { neutralizeRuleList(sheets[i]?.cssRules); } catch { /* cross-origin sheet */ }
  }
  const styled = document.querySelectorAll<HTMLElement>('[style*="vh"]');
  for (let i = 0; i < styled.length; i += 1) {
    const s = styled[i]!.style;
    if (s.minHeight && /\d(?:d|s|l)?vh\b/i.test(s.minHeight)) s.minHeight = "0px";
    if (s.height && /^100(?:\.0+)?(?:d|s|l)?vh$/i.test(s.height.trim())) s.height = "auto";
  }
}
