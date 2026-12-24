import { PAGE_ZOOM_MAX, PAGE_ZOOM_MIN, PROTOCOL_MARK } from "../../../shared/canvas/runtime-constants";
import { clamp, createHandshake, createMotionStateController, cssPath, extractElementText, handleInteractClick, parseLinkTarget, postRuntime, resolveCommentTarget, viewRect } from "./shared";

/**
 * Mobile / read-only artboard iframe runtime. Compiled by esbuild to a self-contained minified IIFE
 * and injected into `previewHtml()` srcdoc.
 */
const ZOOM_MIN = PAGE_ZOOM_MIN;
const ZOOM_MAX = PAGE_ZOOM_MAX;
const DRAG_THRESHOLD = 6;
const PAN_LIMIT = 1e7;
const DOUBLE_TAP_MS = 300;
const DOUBLE_TAP_PX = 30;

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
let hoverBox: HTMLElement | null = null;
let pickBox: HTMLElement | null = null;
let interactHeld = false;
let interactPointer = false;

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

function limitPan(offset: number): number {
  return offset < -PAN_LIMIT ? -PAN_LIMIT : offset > PAN_LIMIT ? PAN_LIMIT : offset;
}

function fitZoom(): number {
  const content = contentSize();
  const viewport = visibleViewport();
  if (!(content.width > 0) || !(content.height > 0) || !(viewport.width > 0) || !(viewport.height > 0)) return 1;
  return Math.max(ZOOM_MIN, Math.min(1, viewport.width / content.width, viewport.height / content.height));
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
  panX = limitPan(panX);
  panY = limitPan(panY);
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

function isOurs(el: Node | null): boolean {
  if (!(el instanceof Element)) return false;
  return el === hoverBox || el === pickBox || el.hasAttribute("data-dc-annotate");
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

function setAnnotate(on: boolean): void {
  annotate = on === true;
  if (!annotate) {
    hovered = null;
    annotated = null;
    if (hoverBox) hoverBox.style.display = "none";
    if (pickBox) pickBox.style.display = "none";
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

function pickAt(clientX: number, clientY: number): void {
  const el = target(document.elementFromPoint(clientX, clientY));
  if (!el) return;
  annotated = el;
  hovered = null;
  drawAnnotate();
  const anchor = describeAnchor(el);
  postRuntime({ type: "pick", picked: anchor, anchor, viewport: viewRect(el) });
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
  if (message.type !== "page-zoom") return;
  if (handshake.state.hostRev >= 2 && handshake.state.hostCaps.indexOf("page-zoom") < 0) return;
  const viewport = message.viewport as { width?: unknown; height?: unknown } | undefined;
  if (viewport && typeof viewport.width === "number" && viewport.width > 0) viewWidth = viewport.width;
  if (viewport && typeof viewport.height === "number" && viewport.height > 0) viewHeight = viewport.height;
  let scale = typeof message.scale === "number" && Number.isFinite(message.scale) ? message.scale : Number.NaN;
  if (!(scale >= ZOOM_MIN)) scale = ZOOM_MIN;
  if (scale > ZOOM_MAX) scale = ZOOM_MAX;
  zoom = scale;
  if (message.center === true) centerPan();
  else {
    panX = 0;
    panY = 0;
  }
  applyZoom();
  reportScale(false);
});

let pinch: { scale: number; distance: number; anchorX: number; anchorY: number } | null = null;
let drag: { x: number; y: number; panX: number; panY: number; active: boolean } | null = null;
let suppressClick = false;
let lastTap: { time: number; x: number; y: number } | null = null;

function toggleZoomAt(clientX: number, clientY: number): void {
  const fit = fitZoom();
  if (fit < 1 && Math.abs(zoom - fit) < 0.005) {
    const pointX = (clientX - panX) / zoom;
    const pointY = (clientY - panY) / zoom;
    zoom = clamp(1, ZOOM_MIN, ZOOM_MAX);
    panX = clientX - pointX * zoom;
    panY = clientY - pointY * zoom;
  } else {
    zoom = fit;
    centerPan();
  }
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
  reportScale(false);
}

document.addEventListener("touchstart", (event) => {
  suppressClick = false;
  if (event.touches.length >= 2) {
    drag = null;
    event.preventDefault();
    beginPinch(event.touches);
    return;
  }
  const t0 = event.touches[0];
  if (t0) drag = { x: t0.clientX, y: t0.clientY, panX, panY, active: false };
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
  const dx = t0.clientX - drag.x;
  const dy = t0.clientY - drag.y;
  if (!drag.active) {
    if (dx * dx + dy * dy < DRAG_THRESHOLD * DRAG_THRESHOLD) return;
    drag.active = true;
    suppressClick = true;
  }
  event.preventDefault();
  panX = drag.panX + dx;
  panY = drag.panY + dy;
  applyZoom();
}, { capture: true, passive: false });

function lift(event: TouchEvent): void {
  if (event.touches.length >= 2) return;
  if (pinch) {
    event.preventDefault();
    endPinch();
    lastTap = null;
  }
  if (!drag) return;
  if (drag.active) {
    event.preventDefault();
    reportScale(false);
    lastTap = null;
  } else if (event.touches.length === 0) {
    const touch = event.changedTouches[0];
    if (annotate && touch) {
      event.preventDefault();
      suppressClick = true;
      lastTap = null;
      drag = null;
      pickAt(touch.clientX, touch.clientY);
      return;
    }
    const now = Date.now();
    const close = touch && lastTap && now - lastTap.time < DOUBLE_TAP_MS &&
      Math.abs(touch.clientX - lastTap.x) < DOUBLE_TAP_PX &&
      Math.abs(touch.clientY - lastTap.y) < DOUBLE_TAP_PX;
    if (touch && close) {
      event.preventDefault();
      suppressClick = true;
      lastTap = null;
      toggleZoomAt(touch.clientX, touch.clientY);
    } else if (touch) {
      lastTap = { time: now, x: touch.clientX, y: touch.clientY };
    }
  }
  drag = null;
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
  if (!dest) return;
  event.preventDefault();
  postRuntime(dest.message);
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
});

function report(): void {
  const height = contentSize().height;
  if (Math.abs(height - lastHeight) < 1) return;
  lastHeight = height;
  postRuntime({ type: "size", height });
}

function start(): void {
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
  window.addEventListener("load", report);
  try { document.fonts?.ready?.then(() => report(), () => {}); } catch { /* ignore */ }
  window.addEventListener("resize", report);
}

if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start);
else start();
