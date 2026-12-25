import { PAGE_ZOOM_MAX, PAGE_ZOOM_MIN, PROTOCOL_MARK } from "../../../shared/canvas/runtime-constants";
import {
  buildSelectionChain,
  clamp,
  createHandshake,
  createMotionStateController,
  cssPath,
  extractElementText,
  handleInteractClick,
  parseLinkTarget,
  postRuntime,
  resolveCommentTarget,
  viewRect,
} from "./shared";

/**
 * Mobile / read-only artboard iframe runtime. Compiled by esbuild to a self-contained minified IIFE
 * and injected into `previewHtml()` srcdoc.
 */
const ZOOM_MIN = PAGE_ZOOM_MIN;
const ZOOM_MAX = PAGE_ZOOM_MAX;
const DRAG_THRESHOLD = 6;
const DOUBLE_TAP_MS = 300;
const DOUBLE_TAP_PX = 30;
const SWIPE_MIN_DX = 56;
const SWIPE_AXIS_RATIO = 1.8;
const BOTTOM_BREATHING_PX = 48;
const INTERACTIVE_TAP_SELECTOR =
  'a, button, input, textarea, select, option, label, summary, [role="button"], [role="link"], [role="tab"], [role="menuitem"], [role="switch"], [role="checkbox"], [role="radio"], [role="option"], [tabindex]:not([tabindex="-1"]), [contenteditable], [data-dc-link], [onclick]';

const handshake = createHandshake(["page-zoom", "motion", "dc-state"]);
const motionState = createMotionStateController();
let lastHeight = -1;
let zoom = 1;
let panX = 0;
let panY = 0;
let viewWidth = 0;
let viewHeight = 0;
let lastScaleReport = 0;
let annotate = false;
let hovered: Element | null = null;
let annotated: Element | null = null;
let pickChain: Element[] = [];
let pickIndex = 0;
let hoverBox: HTMLElement | null = null;
let pickBox: HTMLElement | null = null;
let interactHeld = false;
let interactPointer = false;
let tapTimer = 0;
let lastTouchEndAt = 0;

function contentSize(): { width: number; height: number } {
  const body = document.body;
  if (!body) return { width: 0, height: 0 };
  return {
    width: Math.max(body.offsetWidth, body.scrollWidth),
    height: Math.max(body.offsetHeight, body.scrollHeight),
  };
}

function visibleViewport(): { width: number; height: number } {
  return {
    width: viewWidth > 0 ? viewWidth : window.innerWidth,
    height: viewHeight > 0 ? viewHeight : window.innerHeight,
  };
}

/**
 * Elastic viewport boundary constraint: keeps at least 20% of the artboard visible inside the
 * viewport during gestures so the reader can never pan the artboard off-screen into empty space.
 */
function clampAxis(offset: number, scaledSize: number, viewSize: number, extraEndSlack = 0): number {
  if (!(scaledSize > 0) || !(viewSize > 0)) return 0;
  if (scaledSize >= viewSize) {
    const slack = Math.min(viewSize * 0.2, 48);
    const min = viewSize - scaledSize - extraEndSlack - slack;
    const max = slack;
    return clamp(offset, min, max);
  }
  const keep = Math.max(scaledSize * 0.2, Math.min(scaledSize, 40));
  const min = keep - scaledSize;
  const max = viewSize - keep;
  return clamp(offset, min, max);
}

function clampPanToViewport(): void {
  const content = contentSize();
  const viewport = visibleViewport();
  if (!(content.width > 0) || !(content.height > 0) || !(viewport.width > 0) || !(viewport.height > 0)) return;
  panX = clampAxis(panX, content.width * zoom, viewport.width, 0);
  panY = clampAxis(panY, content.height * zoom, viewport.height, BOTTOM_BREATHING_PX);
}

/** Settles elastic overscroll back onto the comfortable reading bounds after a gesture ends. */
function settlePan(): void {
  const content = contentSize();
  const viewport = visibleViewport();
  if (!(content.width > 0) || !(content.height > 0) || !(viewport.width > 0) || !(viewport.height > 0)) return;
  const sw = content.width * zoom;
  const sh = content.height * zoom;
  panX = sw <= viewport.width ? (viewport.width - sw) / 2 : clamp(panX, viewport.width - sw, 0);
  panY = sh <= viewport.height
    ? clamp(panY, 0, Math.max(0, viewport.height - sh))
    : clamp(panY, viewport.height - sh - BOTTOM_BREATHING_PX, 0);
}

/** Fits artboard width to viewport without enlarging above 100% (so 390px flow pages have fit === 1). */
function fitZoom(): number {
  const content = contentSize();
  const viewport = visibleViewport();
  if (!(content.width > 0) || !(viewport.width > 0)) return 1;
  return Math.max(ZOOM_MIN, Math.min(1, viewport.width / content.width));
}

function centerPan(): void {
  const content = contentSize();
  const viewport = visibleViewport();
  panX = (viewport.width - content.width * zoom) / 2;
  panY = 0;
}

function applyZoom(): void {
  const body = document.body;
  if (!body) return;
  clampPanToViewport();
  body.style.transformOrigin = "0 0";
  body.style.transform = `translate(${panX}px, ${panY}px) scale(${zoom})`;
  document.documentElement.style.overflow = "hidden";
  document.documentElement.style.touchAction = "none";
  body.style.overflow = "hidden";
  drawAnnotate();
}

function reportScale(active: boolean): void {
  const now = Date.now();
  if (active && now - lastScaleReport < 60) return;
  lastScaleReport = now;
  const message: Record<string, unknown> = { type: "page-scale", scale: zoom, pan: { x: panX, y: panY } };
  if (active) message.active = true;
  postRuntime(message);
}

function cancelTapTimer(): void {
  if (!tapTimer) return;
  window.clearTimeout(tapTimer);
  tapTimer = 0;
}

function isInteractiveTapTarget(el: EventTarget | null): boolean {
  if (!(el instanceof Element) || isOurs(el)) return false;
  if (parseLinkTarget(el, isOurs)) return true;
  if (el.closest(INTERACTIVE_TAP_SELECTOR)) return true;
  for (let node: Element | null = el; node && node !== document.body && node !== document.documentElement; node = node.parentElement) {
    if (isOurs(node)) return false;
    try {
      if (getComputedStyle(node).cursor === "pointer") return true;
    } catch {
      /* ignore detached element */
    }
  }
  return false;
}

function scheduleTap(): void {
  cancelTapTimer();
  tapTimer = window.setTimeout(() => {
    tapTimer = 0;
    if (annotate || pinch || drag) return;
    postRuntime({ type: "tap" });
  }, DOUBLE_TAP_MS);
}

function isOurs(el: Node | null): boolean {
  if (!(el instanceof Element)) return false;
  return el === hoverBox || el === pickBox || el.hasAttribute("data-dc-annotate");
}

function isProtoRibbonElement(el: Element): boolean {
  const tag = el.tagName;
  if (tag === "SCRIPT" || tag === "STYLE" || tag === "LINK" || isOurs(el)) return false;
  const cls = typeof (el as HTMLElement).className === "string" ? (el as HTMLElement).className : "";
  const aria = el.getAttribute("aria-label") || "";
  const dcId = el.getAttribute("data-dc-id") || "";
  const explicit =
    /\b(?:proto-ribbon|canvas-nav|artboard-nav|deck-nav|prototype-nav)\b/i.test(cls) ||
    /画布导航|原型导航|页面切换|artboard\s*nav/i.test(aria) || // i18n-ignore
    /^(?:ribbon|proto-ribbon|canvas-nav)$/i.test(dcId);
  if (tag !== "NAV" && !explicit) return false;
  if (el.querySelector("h1,input,select,textarea")) return false;
  const links = el.querySelectorAll("a");
  if (links.length < 2) return false;
  let hit = 0;
  for (let i = 0; i < links.length; i += 1) {
    const a = links[i]!;
    const href = (a.getAttribute("href") || "").trim();
    if (
      a.hasAttribute("data-dc-link") ||
      (href && !/^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(href) && /\.html?(?:[?#].*)?$/i.test(href))
    ) {
      hit += 1;
    }
  }
  return hit >= 2 && hit / links.length >= 0.75;
}

/** Hides redundant top-level multi-page prototype ribbons so the mobile chrome never doubles navigation. */
function hideProtoRibbon(): void {
  const b = document.body;
  if (!b) return;
  let inspected = 0;
  for (let i = 0; i < b.children.length && inspected < 4; i += 1) {
    const el = b.children[i];
    if (!el || el.tagName === "SCRIPT" || el.tagName === "STYLE" || el.tagName === "LINK" || isOurs(el)) continue;
    inspected += 1;
    if (isProtoRibbonElement(el)) {
      (el as HTMLElement).style.setProperty("display", "none", "important");
      return;
    }
  }
}

function outlineBox(name: string): HTMLElement | null {
  let box = document.querySelector<HTMLElement>(`[data-dc-annotate='${name}']`);
  if (box) return box;
  if (!document.body) return null;
  box = document.createElement("div");
  box.setAttribute("data-dc-annotate", name);
  box.style.position = "fixed";
  box.style.boxSizing = "border-box";
  box.style.pointerEvents = "none";
  box.style.display = "none";
  box.style.borderRadius = "4px";
  box.style.zIndex = "2147483647";
  box.style.border = "2px solid #d97757";
  box.style.background = name === "pick" ? "rgba(217,119,87,.18)" : "rgba(217,119,87,.1)";
  document.body.appendChild(box);
  return box;
}

function placeBox(box: HTMLElement | null, el: Element | null): void {
  if (!box) return;
  if (!el || !el.isConnected) {
    box.style.display = "none";
    return;
  }
  const r = el.getBoundingClientRect();
  box.style.display = "block";
  box.style.left = `${(r.left - panX) / zoom}px`;
  box.style.top = `${(r.top - panY) / zoom}px`;
  box.style.width = `${r.width / zoom}px`;
  box.style.height = `${r.height / zoom}px`;
}

function drawAnnotate(): void {
  if (!annotate) return;
  hoverBox = outlineBox("hover");
  pickBox = outlineBox("pick");
  placeBox(hoverBox, hovered);
  placeBox(pickBox, annotated);
}

function clearSelection(): void {
  hovered = null;
  annotated = null;
  pickChain = [];
  pickIndex = 0;
  if (hoverBox) hoverBox.style.display = "none";
  if (pickBox) pickBox.style.display = "none";
}

function setAnnotate(on: boolean): void {
  annotate = on === true;
  cancelTapTimer();
  if (!annotate) {
    clearSelection();
    return;
  }
  drawAnnotate();
}

function target(el: Element | null): Element | null {
  return resolveCommentTarget(el, isOurs, false);
}

function describeAnchor(el: Element): Record<string, unknown> {
  const r = el.getBoundingClientRect();
  const info: Record<string, unknown> = {
    path: cssPath(el),
    tag: el.tagName.toLowerCase(),
    text: extractElementText(el, 100),
    html: String(el.outerHTML || "").slice(0, 600),
    rect: {
      x: (r.left - panX) / zoom,
      y: (r.top - panY) / zoom,
      width: r.width / zoom,
      height: r.height / zoom,
    },
  };
  const dcId = el.getAttribute("data-dc-id");
  if (dcId) info.dcId = dcId.slice(0, 120);
  return info;
}

function emitPick(el: Element): void {
  annotated = el;
  hovered = null;
  drawAnnotate();
  const anchor = describeAnchor(el);
  postRuntime({
    type: "pick",
    picked: anchor,
    anchor,
    viewport: viewRect(el),
    canExpand: pickIndex + 1 < pickChain.length,
    canShrink: pickIndex > 0,
  });
}

function pickAt(clientX: number, clientY: number): void {
  const el = target(document.elementFromPoint(clientX, clientY));
  if (!el) return;
  pickChain = buildSelectionChain(el, isOurs);
  pickIndex = 0;
  emitPick(el);
}

window.addEventListener("message", (event) => {
  if (event.source !== window.parent) return;
  const message = event.data as Record<string, unknown> | null;
  if (!message || message.mark !== PROTOCOL_MARK) return;
  if (message.type === "welcome") {
    handshake.onWelcome(message);
    return;
  }
  if (message.type === "motion") {
    motionState.applyMotion(message);
    return;
  }
  if (message.type === "dc-state-sync") {
    motionState.syncState(message.state);
    return;
  }
  if (message.type === "annotate") {
    setAnnotate(message.on === true);
    return;
  }
  if (message.type === "clear-selection") {
    clearSelection();
    return;
  }
  if (message.type === "pick-step") {
    if (annotate && pickChain.length > 0) {
      const delta = message.delta === -1 ? -1 : 1;
      const nextIdx = Math.max(0, Math.min(pickChain.length - 1, pickIndex + delta));
      if (nextIdx !== pickIndex && pickChain[nextIdx]?.isConnected) {
        pickIndex = nextIdx;
        emitPick(pickChain[pickIndex]!);
      }
    }
    return;
  }
  if (message.type !== "page-zoom") return;
  if (handshake.state.hostRev >= 2 && handshake.state.hostCaps.indexOf("page-zoom") < 0) return;
  const viewport = message.viewport as { width?: unknown; height?: unknown } | undefined;
  if (viewport && typeof viewport.width === "number" && viewport.width > 0) viewWidth = viewport.width;
  if (viewport && typeof viewport.height === "number" && viewport.height > 0) viewHeight = viewport.height;
  let scale = typeof message.scale === "number" && Number.isFinite(message.scale) ? message.scale : Number.NaN;
  if (!(scale >= ZOOM_MIN)) scale = ZOOM_MIN;
  if (scale > ZOOM_MAX) scale = ZOOM_MAX;
  zoom = scale;
  if (message.preservePan === true) {
    // Preserve current scroll/pan offset (only clamped to the updated bounds by applyZoom).
  } else if (message.center === true) {
    centerPan();
  } else {
    panX = 0;
    panY = 0;
  }
  applyZoom();
  reportScale(false);
});

let pinch: { scale: number; distance: number; anchorX: number; anchorY: number } | null = null;
let drag: { x: number; y: number; curX: number; curY: number; panX: number; panY: number; active: boolean; target: EventTarget | null } | null = null;
let suppressClick = false;
let lastTap: { time: number; x: number; y: number } | null = null;

function toggleZoomAt(clientX: number, clientY: number): void {
  const fit = fitZoom();
  if (fit >= 1) {
    if (zoom < 1.5) {
      const pointX = (clientX - panX) / zoom;
      const pointY = (clientY - panY) / zoom;
      zoom = clamp(2, ZOOM_MIN, ZOOM_MAX);
      panX = clientX - pointX * zoom;
      panY = clientY - pointY * zoom;
    } else {
      zoom = 1;
      centerPan();
    }
  } else if (Math.abs(zoom - fit) < 0.02) {
    const pointX = (clientX - panX) / zoom;
    const pointY = (clientY - panY) / zoom;
    zoom = clamp(1, ZOOM_MIN, ZOOM_MAX);
    panX = clientX - pointX * zoom;
    panY = clientY - pointY * zoom;
  } else {
    zoom = fit;
    centerPan();
  }
  settlePan();
  applyZoom();
  reportScale(false);
}

function touchDistance(a: Touch, b: Touch): number {
  const dx = a.clientX - b.clientX;
  const dy = a.clientY - b.clientY;
  return Math.sqrt(dx * dx + dy * dy);
}

function touchMidpoint(a: Touch, b: Touch): { x: number; y: number } {
  return { x: (a.clientX + b.clientX) / 2, y: (a.clientY + b.clientY) / 2 };
}

function beginPinch(touches: TouchList): void {
  const a = touches[0], b = touches[1];
  if (!a || !b) return;
  cancelTapTimer();
  const mid = touchMidpoint(a, b);
  pinch = {
    scale: zoom,
    distance: touchDistance(a, b),
    anchorX: (mid.x - panX) / zoom,
    anchorY: (mid.y - panY) / zoom,
  };
  lastTap = null;
  reportScale(true);
}

function movePinch(touches: TouchList): void {
  const a = touches[0], b = touches[1];
  if (!pinch || !a || !b) return;
  const mid = touchMidpoint(a, b);
  const spread = touchDistance(a, b);
  const ratio = pinch.distance > 0 && spread > 0 ? spread / pinch.distance : 1;
  zoom = clamp(pinch.scale * ratio, ZOOM_MIN, ZOOM_MAX);
  panX = mid.x - pinch.anchorX * zoom;
  panY = mid.y - pinch.anchorY * zoom;
  applyZoom();
  reportScale(true);
}

function endPinch(): void {
  if (!pinch) return;
  pinch = null;
  settlePan();
  applyZoom();
  reportScale(false);
}

function maybeEmitEdgeSwipe(finished: { x: number; y: number; curX: number; curY: number; panX: number }): boolean {
  if (annotate) return false;
  const dx = finished.curX - finished.x;
  const dy = finished.curY - finished.y;
  if (Math.abs(dx) <= SWIPE_MIN_DX || Math.abs(dx) <= Math.abs(dy) * SWIPE_AXIS_RATIO) return false;
  const content = contentSize();
  const viewport = visibleViewport();
  const sw = content.width * zoom;
  const vw = viewport.width;
  const atLeftEdge = sw <= vw + 2 || finished.panX >= -4;
  const atRightEdge = sw <= vw + 2 || finished.panX <= vw - sw + 4;
  if (dx < 0 && atRightEdge) {
    postRuntime({ type: "swipe", delta: 1 });
    return true;
  }
  if (dx > 0 && atLeftEdge) {
    postRuntime({ type: "swipe", delta: -1 });
    return true;
  }
  return false;
}

document.addEventListener("touchstart", (event) => {
  suppressClick = false;
  cancelTapTimer();
  if (event.touches.length >= 2) {
    drag = null;
    event.preventDefault();
    beginPinch(event.touches);
    return;
  }
  const t0 = event.touches[0];
  if (t0) {
    drag = {
      x: t0.clientX,
      y: t0.clientY,
      curX: t0.clientX,
      curY: t0.clientY,
      panX,
      panY,
      active: false,
      target: event.target,
    };
  }
}, { capture: true, passive: false });

document.addEventListener("touchmove", (event) => {
  if (event.touches.length >= 2) {
    if (!pinch) beginPinch(event.touches);
    event.preventDefault();
    movePinch(event.touches);
    return;
  }
  const t0 = event.touches[0];
  if (!drag || pinch || !t0) return;
  drag.curX = t0.clientX;
  drag.curY = t0.clientY;
  const dx = t0.clientX - drag.x;
  const dy = t0.clientY - drag.y;
  if (!drag.active) {
    if (dx * dx + dy * dy < DRAG_THRESHOLD * DRAG_THRESHOLD) return;
    drag.active = true;
    suppressClick = true;
    cancelTapTimer();
  }
  event.preventDefault();
  panX = drag.panX + dx;
  panY = drag.panY + dy;
  applyZoom();
}, { capture: true, passive: false });

function lift(event: TouchEvent): void {
  if (event.type === "touchcancel") {
    cancelTapTimer();
    pinch = null;
    drag = null;
    lastTap = null;
    settlePan();
    applyZoom();
    reportScale(false);
    return;
  }
  if (event.touches.length >= 2) return;
  if (pinch) {
    event.preventDefault();
    endPinch();
    lastTap = null;
  }
  const activeDrag = drag;
  if (!activeDrag) return;
  const now = Date.now();
  lastTouchEndAt = now;
  if (activeDrag.active) {
    event.preventDefault();
    drag = null;
    maybeEmitEdgeSwipe(activeDrag);
    settlePan();
    applyZoom();
    reportScale(false);
    lastTap = null;
    return;
  }
  drag = null;
  if (event.touches.length === 0) {
    const touch = event.changedTouches[0];
    if (annotate && touch) {
      event.preventDefault();
      suppressClick = true;
      lastTap = null;
      pickAt(touch.clientX, touch.clientY);
      return;
    }
    if (isInteractiveTapTarget(activeDrag.target)) {
      lastTap = null;
      cancelTapTimer();
      return;
    }
    const close = touch && lastTap && now - lastTap.time < DOUBLE_TAP_MS &&
      Math.abs(touch.clientX - lastTap.x) < DOUBLE_TAP_PX &&
      Math.abs(touch.clientY - lastTap.y) < DOUBLE_TAP_PX;
    if (touch && close) {
      event.preventDefault();
      suppressClick = true;
      lastTap = null;
      cancelTapTimer();
      toggleZoomAt(touch.clientX, touch.clientY);
    } else if (touch) {
      lastTap = { time: now, x: touch.clientX, y: touch.clientY };
      scheduleTap();
    }
  }
}

document.addEventListener("touchend", lift, { capture: true, passive: false });
document.addEventListener("touchcancel", lift, { capture: true, passive: false });

document.addEventListener("pointerdown", (event) => {
  if (!annotate) return;
  const mod = Boolean(event.metaKey || event.ctrlKey);
  if (!mod && interactHeld) interactHeld = false;
  interactPointer = mod;
}, true);

document.addEventListener("pointermove", (event) => {
  if (!annotate || drag || pinch) return;
  const mod = Boolean(event.metaKey || event.ctrlKey);
  if (mod) {
    if (hovered) {
      hovered = null;
      drawAnnotate();
    }
    return;
  }
  if (interactHeld) interactHeld = false;
  const el = target(document.elementFromPoint(event.clientX, event.clientY));
  if (el === hovered) return;
  hovered = el;
  drawAnnotate();
}, true);

document.addEventListener("pointerleave", () => {
  if (!annotate || !hovered) return;
  hovered = null;
  drawAnnotate();
}, true);

document.addEventListener("click", (event) => {
  if (suppressClick) {
    suppressClick = false;
    interactPointer = false;
    event.preventDefault();
    event.stopPropagation();
    return;
  }
  const passthrough = Boolean(event.metaKey || event.ctrlKey || interactPointer);
  if (annotate && passthrough) {
    interactPointer = true;
    queueMicrotask(() => { interactPointer = false; });
    handleInteractClick(event, isOurs);
    return;
  }
  interactPointer = false;
  if (annotate && !passthrough) {
    event.preventDefault();
    event.stopPropagation();
    pickAt(event.clientX, event.clientY);
    return;
  }
  const dest = parseLinkTarget(event.target, isOurs);
  if (dest) {
    cancelTapTimer();
    event.preventDefault();
    postRuntime(dest.message);
    return;
  }
  if (event.detail >= 2) {
    cancelTapTimer();
    return;
  }
  // Mouse/desktop fallback for single-tap immersive toggle (touch already scheduled in lift()).
  if (Date.now() - lastTouchEndAt > 450 && !isInteractiveTapTarget(event.target)) {
    scheduleTap();
  }
}, true);

window.addEventListener("keydown", (event) => {
  if (event.key === "Meta" || event.key === "Control") {
    interactHeld = true;
    if (annotate && hovered) {
      hovered = null;
      drawAnnotate();
    }
  }
}, true);

window.addEventListener("keyup", (event) => {
  if ((event.key === "Meta" || event.key === "Control") && !event.metaKey && !event.ctrlKey) {
    interactHeld = false;
  }
}, true);

window.addEventListener("blur", () => {
  interactHeld = false;
  interactPointer = false;
  cancelTapTimer();
});

function report(): void {
  const height = contentSize().height;
  if (Math.abs(height - lastHeight) < 1) return;
  lastHeight = height;
  postRuntime({ type: "size", height });
}

function start(): void {
  hideProtoRibbon();
  handshake.sendHello();
  if (window.ResizeObserver) {
    const observer = new ResizeObserver(report);
    observer.observe(document.documentElement);
    if (document.body) observer.observe(document.body);
  }
  if (window.MutationObserver && document.body) {
    let mutTimer = 0;
    const triggerMutation = () => {
      if (mutTimer) return;
      mutTimer = window.setTimeout(() => {
        mutTimer = 0;
        hideProtoRibbon();
        report();
      }, 120);
    };
    new MutationObserver(triggerMutation).observe(document.body, {
      subtree: true,
      childList: true,
      attributes: true,
      characterData: true,
    });
  }
  lastHeight = contentSize().height;
  postRuntime({ type: "ready", height: lastHeight });
  window.addEventListener("load", () => {
    hideProtoRibbon();
    report();
  });
  try { document.fonts?.ready?.then(() => report(), () => {}); } catch { /* ignore */ }
  window.addEventListener("resize", report);
}

if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start);
else start();
