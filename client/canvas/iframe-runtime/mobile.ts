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
 *
 * Dual-mode architecture for locked 120 FPS iOS/Android reading:
 * 1. Native scroll mode (`inNativeScroll = true`, active for phone flow pages at 100%):
 *    Detaches all non-passive `touchmove` listeners and hands vertical scrolling + inner overflow-x
 *    containers directly to the WebView's hardware UIScrollView/compositor thread (0 JS per frame,
 *    0 horizontal drift via `overflow-x: hidden; overscroll-behavior-x: none`).
 * 2. Zero-thrash GPU transform mode (`inNativeScroll = false`, active when zoomed != 100%, in
 *    desktop view, or on fixed-height frames): caches content dimensions outside touch/rAF loops,
 *    writes static CSS once on mode switch, and writes only `body.style.transform` per frame with
 *    strict horizontal lock, directional axis lock, and 60/120Hz inertial scrolling.
 */
const ZOOM_MIN = PAGE_ZOOM_MIN;
const ZOOM_MAX = PAGE_ZOOM_MAX;
const DRAG_THRESHOLD = 8;
const AXIS_LOCK_RATIO = 1.5;
const DOUBLE_TAP_MS = 300;
const DOUBLE_TAP_PX = 30;
const SWIPE_MIN_DX = 56;
const SWIPE_AXIS_RATIO = 1.8;
const BOTTOM_BREATHING_PX = 48;
const Y_OVERSCROLL_SLACK_PX = 36;
const Y_OVERSCROLL_DAMP = 0.35;
const VELOCITY_WINDOW_MS = 100;
const VELOCITY_STALE_MS = 110;
const MOMENTUM_MIN_SPEED = 0.14;
const MOMENTUM_STOP_SPEED = 0.03;
const MOMENTUM_MAX_SPEED = 4.5;
const MOMENTUM_DECAY_60HZ = 0.95;
const NATIVE_SCROLL_REPORT_MS = 120;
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
let cachedContentW = 0;
let cachedContentH = 0;
let hostAllowsNativeScroll = false;
let inNativeScroll = false;
let listenerMode: "none" | "native" | "transform" = "none";
let lastScaleReport = 0;
let scrollReportTimer = 0;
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
let momentumId = 0;
let momentumLastTime = 0;
let momentumVx = 0;
let momentumVy = 0;
let momentumScroller: HTMLElement | null = null;

function nowMs(): number {
  return typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now();
}

function scheduleFrame(cb: FrameRequestCallback): number {
  return typeof window.requestAnimationFrame === "function"
    ? window.requestAnimationFrame(cb)
    : window.setTimeout(() => cb(nowMs()), 16);
}

function cancelFrame(id: number): void {
  if (typeof window.cancelAnimationFrame === "function") window.cancelAnimationFrame(id);
  else window.clearTimeout(id);
}

function currentScrollX(): number {
  return window.scrollX || document.documentElement?.scrollLeft || document.body?.scrollLeft || 0;
}

function currentScrollY(): number {
  return window.scrollY || document.documentElement?.scrollTop || document.body?.scrollTop || 0;
}

function scrollNativeTo(y: number): void {
  const top = Math.max(0, y);
  try {
    if (typeof window.scrollTo === "function") window.scrollTo(0, top);
    else if (document.documentElement) document.documentElement.scrollTop = top;
  } catch {
    /* ignore */
  }
}

/** Reads layout dimensions once outside hot touch/rAF loops to guarantee zero layout thrashing. */
function refreshContentMetrics(): { width: number; height: number } {
  const body = document.body;
  if (!body) {
    cachedContentW = 0;
    cachedContentH = 0;
    return { width: 0, height: 0 };
  }
  const width = body.offsetWidth > 0 ? body.offsetWidth : body.scrollWidth;
  const height = Math.max(body.offsetHeight, body.scrollHeight);
  cachedContentW = width;
  cachedContentH = height;
  return { width, height };
}

function contentSize(): { width: number; height: number } {
  if (cachedContentW > 0 && cachedContentH > 0) {
    return { width: cachedContentW, height: cachedContentH };
  }
  return refreshContentMetrics();
}

function visibleViewport(): { width: number; height: number } {
  return {
    width: viewWidth > 0 ? viewWidth : window.innerWidth,
    height: viewHeight > 0 ? viewHeight : window.innerHeight,
  };
}

function hasHorizontalOverflow(content: { width: number }, viewport: { width: number }): boolean {
  return content.width * zoom > viewport.width + 2;
}

function shouldUseNativeScroll(): boolean {
  if (!hostAllowsNativeScroll) return false;
  if (Math.abs(zoom - 1) >= 0.01) return false;
  return !hasHorizontalOverflow(contentSize(), visibleViewport());
}

function settledBounds(content: { width: number; height: number }, viewport: { width: number; height: number }) {
  const sw = content.width * zoom;
  const sh = content.height * zoom;
  const fitsX = sw <= viewport.width + 2;
  const centeredX = sw < viewport.width ? (viewport.width - sw) / 2 : 0;
  const minX = fitsX ? centeredX : viewport.width - sw;
  const maxX = fitsX ? centeredX : 0;
  const minY = sh <= viewport.height ? 0 : viewport.height - sh - BOTTOM_BREATHING_PX;
  const maxY = 0;
  return { sw, sh, fitsX, minX, maxX, minY, maxY };
}

function rubberBand(offset: number, min: number, max: number, slack: number): number {
  if (offset < min) return min - Math.min(slack, (min - offset) * Y_OVERSCROLL_DAMP);
  if (offset > max) return max + Math.min(slack, (offset - max) * Y_OVERSCROLL_DAMP);
  return offset;
}

function clampPanToViewport(allowRubberBandY = false): void {
  const content = contentSize();
  const viewport = visibleViewport();
  if (!(content.width > 0) || !(content.height > 0) || !(viewport.width > 0) || !(viewport.height > 0)) return;
  const b = settledBounds(content, viewport);
  panX = clamp(panX, b.minX, b.maxX);
  panY = allowRubberBandY && b.sh > viewport.height
    ? rubberBand(panY, b.minY, b.maxY, Y_OVERSCROLL_SLACK_PX)
    : clamp(panY, b.minY, b.maxY);
}

function settlePan(): void {
  clampPanToViewport(false);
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
  const sw = content.width * zoom;
  panX = sw < viewport.width ? (viewport.width - sw) / 2 : 0;
  panY = 0;
}

function applyNativeModeStyles(): void {
  const html = document.documentElement;
  const body = document.body;
  if (html) {
    html.style.overflow = "";
    html.style.overflowX = "hidden";
    html.style.overflowY = "auto";
    html.style.overscrollBehavior = "";
    html.style.overscrollBehaviorX = "none";
    html.style.touchAction = "manipulation";
    (html.style as unknown as Record<string, string>).webkitOverflowScrolling = "touch";
  }
  if (body) {
    body.style.overflowX = "hidden";
    body.style.overflowY = "";
    body.style.overscrollBehavior = "";
    body.style.overscrollBehaviorX = "none";
    body.style.transformOrigin = "";
    body.style.transform = "";
    body.style.paddingBottom = `${BOTTOM_BREATHING_PX}px`;
  }
}

function applyTransformModeStyles(): void {
  const html = document.documentElement;
  const body = document.body;
  if (html) {
    html.style.overflow = "hidden";
    html.style.overscrollBehavior = "none";
    html.style.touchAction = "none";
  }
  if (body) {
    body.style.overflowX = "hidden";
    body.style.overscrollBehavior = "none";
    body.style.paddingBottom = "";
    body.style.transformOrigin = "0 0";
  }
}

/** Hot-path transform paint: zero DOM reads, zero static-style rewrites, 1 GPU transform write. */
function paintTransform(allowRubberBandY = false): void {
  const body = document.body;
  if (!body) return;
  clampPanToViewport(allowRubberBandY);
  body.style.transform = `translate3d(${panX}px, ${panY}px, 0) scale(${zoom})`;
  if (annotate && (hovered || annotated)) drawAnnotate();
}

function cancelScrollReportTimer(): void {
  if (!scrollReportTimer) return;
  window.clearTimeout(scrollReportTimer);
  scrollReportTimer = 0;
}

function setTouchListeners(next: "native" | "transform"): void {
  if (listenerMode === next) return;
  if (listenerMode === "native") {
    document.removeEventListener("touchstart", onNativeTouchStart, true);
    document.removeEventListener("touchend", onNativeTouchEnd, true);
    document.removeEventListener("touchcancel", onNativeTouchCancel, true);
  } else if (listenerMode === "transform") {
    document.removeEventListener("touchstart", onTransformTouchStart, true);
    document.removeEventListener("touchmove", onTransformTouchMove, true);
    document.removeEventListener("touchend", onTransformTouchEnd, true);
    document.removeEventListener("touchcancel", onTransformTouchEnd, true);
  }
  listenerMode = next;
  if (next === "native") {
    // Passive-only & zero `touchmove` listener: iOS WKWebView runs 100% on hardware 120Hz UIScrollView thread.
    document.addEventListener("touchstart", onNativeTouchStart, { capture: true, passive: true });
    document.addEventListener("touchend", onNativeTouchEnd, { capture: true, passive: true });
    document.addEventListener("touchcancel", onNativeTouchCancel, { capture: true, passive: true });
  } else {
    document.addEventListener("touchstart", onTransformTouchStart, { capture: true, passive: false });
    document.addEventListener("touchmove", onTransformTouchMove, { capture: true, passive: false });
    document.addEventListener("touchend", onTransformTouchEnd, { capture: true, passive: false });
    document.addEventListener("touchcancel", onTransformTouchEnd, { capture: true, passive: false });
  }
}

function enterNativeScrollMode(targetScrollY?: number): void {
  stopMomentum();
  cancelScrollReportTimer();
  drag = null;
  pinch = null;
  inNativeScroll = true;
  zoom = 1;
  panX = 0;
  applyNativeModeStyles();
  setTouchListeners("native");
  if (typeof targetScrollY === "number" && Number.isFinite(targetScrollY)) {
    const nextY = Math.max(0, Math.round(targetScrollY));
    scrollNativeTo(nextY);
    panY = -nextY;
  } else {
    panY = -currentScrollY();
  }
  if (annotate && (hovered || annotated)) drawAnnotate();
}

function exitNativeToTransform(scrollY: number): void {
  cancelScrollReportTimer();
  nativeTouch = null;
  inNativeScroll = false;
  panX = 0;
  panY = -Math.max(0, scrollY);
  applyTransformModeStyles();
  setTouchListeners("transform");
  scrollNativeTo(0);
  refreshContentMetrics();
}

function stopMomentum(): boolean {
  if (!momentumId) return false;
  cancelFrame(momentumId);
  momentumId = 0;
  momentumVx = 0;
  momentumVy = 0;
  momentumScroller = null;
  return true;
}

function stepMomentum(frameNow: number): void {
  momentumId = 0;
  const dt = Math.max(1, Math.min(48, frameNow - momentumLastTime));
  momentumLastTime = frameNow;
  const decay = Math.pow(MOMENTUM_DECAY_60HZ, dt / 16.667);

  if (momentumScroller) {
    const prevLeft = momentumScroller.scrollLeft;
    momentumScroller.scrollLeft = prevLeft - momentumVx * dt;
    const moved = Math.abs(momentumScroller.scrollLeft - prevLeft) > 0.2;
    momentumVx *= decay;
    if (moved && Math.abs(momentumVx) >= MOMENTUM_STOP_SPEED) {
      momentumId = scheduleFrame(stepMomentum);
    } else {
      momentumScroller = null;
      momentumVx = 0;
    }
    return;
  }

  const prevX = panX;
  const prevY = panY;
  panX += momentumVx * dt;
  panY += momentumVy * dt;
  paintTransform(false);
  if (Math.abs(panX - prevX) < 0.05) momentumVx = 0;
  if (Math.abs(panY - prevY) < 0.05) momentumVy = 0;
  momentumVx *= decay;
  momentumVy *= decay;

  if (Math.hypot(momentumVx, momentumVy) >= MOMENTUM_STOP_SPEED) {
    momentumId = scheduleFrame(stepMomentum);
  } else {
    momentumVx = 0;
    momentumVy = 0;
    settlePan();
    paintTransform(false);
    reportScale(false);
  }
}

function startMomentum(vx: number, vy: number, scroller: HTMLElement | null = null): void {
  stopMomentum();
  const speed = scroller ? Math.abs(vx) : Math.hypot(vx, vy);
  if (!(speed >= MOMENTUM_MIN_SPEED)) {
    if (!scroller) {
      settlePan();
      paintTransform(false);
      reportScale(false);
    }
    return;
  }
  momentumVx = clamp(vx, -MOMENTUM_MAX_SPEED, MOMENTUM_MAX_SPEED);
  momentumVy = scroller ? 0 : clamp(vy, -MOMENTUM_MAX_SPEED, MOMENTUM_MAX_SPEED);
  momentumScroller = scroller;
  momentumLastTime = nowMs();
  momentumId = scheduleFrame(stepMomentum);
}

function reportScale(active: boolean): void {
  const now = Date.now();
  if (active && now - lastScaleReport < 60) return;
  lastScaleReport = now;
  const reportedPan = inNativeScroll ? { x: 0, y: -currentScrollY() } : { x: panX, y: panY };
  const message: Record<string, unknown> = { type: "page-scale", scale: zoom, pan: reportedPan };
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
  if (inNativeScroll) {
    box.style.left = `${r.left}px`;
    box.style.top = `${r.top}px`;
    box.style.width = `${r.width}px`;
    box.style.height = `${r.height}px`;
    return;
  }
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
  const rect = inNativeScroll
    ? { x: r.left + currentScrollX(), y: r.top + currentScrollY(), width: r.width, height: r.height }
    : { x: (r.left - panX) / zoom, y: (r.top - panY) / zoom, width: r.width / zoom, height: r.height / zoom };
  const info: Record<string, unknown> = {
    path: cssPath(el),
    tag: el.tagName.toLowerCase(),
    text: extractElementText(el, 100),
    html: String(el.outerHTML || "").slice(0, 600),
    rect,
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
  if (typeof message.nativeScroll === "boolean") hostAllowsNativeScroll = message.nativeScroll;
  refreshContentMetrics();

  let scale = typeof message.scale === "number" && Number.isFinite(message.scale) ? message.scale : Number.NaN;
  if (!(scale >= ZOOM_MIN)) scale = ZOOM_MIN;
  if (scale > ZOOM_MAX) scale = ZOOM_MAX;

  const prevZoom = zoom;
  const wasNative = inNativeScroll;
  const prevScrollY = wasNative ? currentScrollY() : 0;
  stopMomentum();
  zoom = scale;

  if (shouldUseNativeScroll()) {
    if (wasNative && message.preservePan === true) {
      // Already scrolling natively — leave user's scroll position untouched.
      return;
    }
    const targetScrollY =
      message.center === true
        ? 0
        : message.preservePan === true
          ? wasNative
            ? prevScrollY
            : Math.max(0, Math.round(-panY / Math.max(prevZoom, 0.1)))
          : 0;
    enterNativeScrollMode(targetScrollY);
    reportScale(false);
    return;
  }

  if (wasNative) {
    exitNativeToTransform(prevScrollY);
  } else {
    applyTransformModeStyles();
    setTouchListeners("transform");
  }

  if (message.preservePan === true) {
    if (!drag && !pinch) settlePan();
  } else if (message.center === true) {
    centerPan();
  } else {
    panX = 0;
    panY = 0;
  }
  paintTransform(false);
  reportScale(false);
});

type DragAxis = "pending" | "y" | "x" | "free" | "x-edge" | "inner-x";
interface TouchSample {
  t: number;
  x: number;
  y: number;
}
interface DragState {
  x: number;
  y: number;
  curX: number;
  curY: number;
  panX: number;
  panY: number;
  active: boolean;
  axis: DragAxis;
  target: EventTarget | null;
  hScroller: HTMLElement | null;
  hScrollStart: number;
  stoppedMomentum: boolean;
  samples: TouchSample[];
}
interface NativeTouchState {
  x: number;
  y: number;
  scrollY: number;
  target: EventTarget | null;
  hScroller: HTMLElement | null;
  hScrollStart: number;
}

let pinch: { scale: number; distance: number; anchorX: number; anchorY: number } | null = null;
let drag: DragState | null = null;
let nativeTouch: NativeTouchState | null = null;
let suppressClick = false;
let lastTap: { time: number; x: number; y: number } | null = null;

function findHorizontalScroller(el: EventTarget | null): HTMLElement | null {
  for (
    let node: Element | null = el instanceof Element ? el : null;
    node && node !== document.body && node !== document.documentElement;
    node = node.parentElement
  ) {
    if (isOurs(node)) return null;
    const htmlEl = node as HTMLElement;
    if (!(htmlEl.scrollWidth > htmlEl.clientWidth + 2)) continue;
    try {
      const ox = getComputedStyle(htmlEl).overflowX;
      if (ox === "auto" || ox === "scroll") return htmlEl;
    } catch {
      /* ignore detached node */
    }
  }
  return null;
}

function canScrollHorizontally(el: HTMLElement, dx: number): boolean {
  const maxLeft = el.scrollWidth - el.clientWidth;
  if (maxLeft <= 2) return false;
  return dx < 0 ? el.scrollLeft < maxLeft - 1 : el.scrollLeft > 1;
}

function recordSample(samples: TouchSample[], x: number, y: number): void {
  const t = nowMs();
  samples.push({ t, x, y });
  while (samples.length > 2 && t - samples[0]!.t > VELOCITY_WINDOW_MS) {
    samples.shift();
  }
}

function computeVelocity(samples: TouchSample[]): { vx: number; vy: number } {
  if (samples.length < 2) return { vx: 0, vy: 0 };
  const newest = samples[samples.length - 1]!;
  if (nowMs() - newest.t > VELOCITY_STALE_MS) return { vx: 0, vy: 0 };
  const oldest = samples[0]!;
  const dt = newest.t - oldest.t;
  if (dt < 8) return { vx: 0, vy: 0 };
  return {
    vx: clamp((newest.x - oldest.x) / dt, -MOMENTUM_MAX_SPEED, MOMENTUM_MAX_SPEED),
    vy: clamp((newest.y - oldest.y) / dt, -MOMENTUM_MAX_SPEED, MOMENTUM_MAX_SPEED),
  };
}

function toggleZoomAt(clientX: number, clientY: number): void {
  stopMomentum();
  refreshContentMetrics();
  const prevZoom = zoom;
  const wasNative = inNativeScroll;
  const prevScrollY = wasNative ? currentScrollY() : 0;
  if (wasNative) {
    panX = 0;
    panY = -prevScrollY;
  }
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
      if (shouldUseNativeScroll()) {
        const targetY = Math.max(0, Math.round(-panY / Math.max(prevZoom, 0.1)));
        enterNativeScrollMode(targetY);
        reportScale(false);
        return;
      }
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

  if (shouldUseNativeScroll()) {
    enterNativeScrollMode(0);
    reportScale(false);
    return;
  }
  if (wasNative) {
    exitNativeToTransform(prevScrollY);
    const pointX = clientX;
    const pointY = clientY + prevScrollY;
    panX = clientX - pointX * zoom;
    panY = clientY - pointY * zoom;
  }
  settlePan();
  paintTransform(false);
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
  stopMomentum();
  cancelTapTimer();
  refreshContentMetrics();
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
  const minZoom = hostAllowsNativeScroll ? 1 : ZOOM_MIN;
  zoom = clamp(pinch.scale * ratio, minZoom, ZOOM_MAX);
  panX = mid.x - pinch.anchorX * zoom;
  panY = mid.y - pinch.anchorY * zoom;
  paintTransform(false);
  reportScale(true);
}

function endPinch(): void {
  if (!pinch) return;
  pinch = null;
  if (shouldUseNativeScroll()) {
    enterNativeScrollMode(Math.max(0, Math.round(-panY)));
    reportScale(false);
    return;
  }
  settlePan();
  paintTransform(false);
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

/** Passive native-scroll touchstart: zero blocking on 1-finger vertical scroll; hands off 2-finger pinch immediately. */
function onNativeTouchStart(event: TouchEvent): void {
  suppressClick = false;
  cancelTapTimer();
  if (event.touches.length >= 2) {
    const sy = currentScrollY();
    exitNativeToTransform(sy);
    beginPinch(event.touches);
    return;
  }
  const t0 = event.touches[0];
  if (!t0) return;
  const hScroller = findHorizontalScroller(event.target);
  nativeTouch = {
    x: t0.clientX,
    y: t0.clientY,
    scrollY: currentScrollY(),
    target: event.target,
    hScroller,
    hScrollStart: hScroller ? hScroller.scrollLeft : 0,
  };
}

function onNativeTouchEnd(event: TouchEvent): void {
  const start = nativeTouch;
  nativeTouch = null;
  if (!start || event.touches.length > 0) return;
  const t0 = event.changedTouches[0];
  if (!t0) return;
  const now = Date.now();
  lastTouchEndAt = now;
  const dx = t0.clientX - start.x;
  const dy = t0.clientY - start.y;
  const scrollDelta = Math.abs(currentScrollY() - start.scrollY);

  if (!annotate && Math.abs(dx) > SWIPE_MIN_DX && Math.abs(dx) > Math.abs(dy) * SWIPE_AXIS_RATIO && scrollDelta < 16) {
    const innerMoved = start.hScroller !== null && Math.abs(start.hScroller.scrollLeft - start.hScrollStart) >= 2;
    const innerCanScroll = start.hScroller !== null && canScrollHorizontally(start.hScroller, dx);
    if (!innerMoved && !innerCanScroll) {
      postRuntime({ type: "swipe", delta: dx < 0 ? 1 : -1 });
    }
    lastTap = null;
    cancelTapTimer();
    return;
  }

  if (dx * dx + dy * dy >= DRAG_THRESHOLD * DRAG_THRESHOLD || scrollDelta >= 4) {
    lastTap = null;
    cancelTapTimer();
    return;
  }

  if (annotate) {
    // Handled cleanly in non-passive `click` listener without double-picking.
    lastTap = null;
    return;
  }
  if (isInteractiveTapTarget(start.target)) {
    lastTap = null;
    cancelTapTimer();
    return;
  }
  const close =
    lastTap !== null &&
    now - lastTap.time < DOUBLE_TAP_MS &&
    Math.abs(t0.clientX - lastTap.x) < DOUBLE_TAP_PX &&
    Math.abs(t0.clientY - lastTap.y) < DOUBLE_TAP_PX;
  if (close) {
    suppressClick = true;
    lastTap = null;
    cancelTapTimer();
    toggleZoomAt(t0.clientX, t0.clientY);
  } else {
    lastTap = { time: now, x: t0.clientX, y: t0.clientY };
    scheduleTap();
  }
}

function onNativeTouchCancel(): void {
  nativeTouch = null;
  cancelTapTimer();
}

function onTransformTouchStart(event: TouchEvent): void {
  suppressClick = false;
  cancelTapTimer();
  const stoppedMomentum = stopMomentum();
  refreshContentMetrics();
  if (event.touches.length >= 2) {
    drag = null;
    event.preventDefault();
    beginPinch(event.touches);
    return;
  }
  const t0 = event.touches[0];
  if (t0) {
    const hScroller = findHorizontalScroller(event.target);
    drag = {
      x: t0.clientX,
      y: t0.clientY,
      curX: t0.clientX,
      curY: t0.clientY,
      panX,
      panY,
      active: false,
      axis: "pending",
      target: event.target,
      hScroller,
      hScrollStart: hScroller ? hScroller.scrollLeft : 0,
      stoppedMomentum,
      samples: [{ t: nowMs(), x: t0.clientX, y: t0.clientY }],
    };
  }
}

function onTransformTouchMove(event: TouchEvent): void {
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
  recordSample(drag.samples, t0.clientX, t0.clientY);
  const dx = t0.clientX - drag.x;
  const dy = t0.clientY - drag.y;
  if (!drag.active) {
    if (dx * dx + dy * dy < DRAG_THRESHOLD * DRAG_THRESHOLD) return;
    drag.active = true;
    suppressClick = true;
    cancelTapTimer();
    const adx = Math.abs(dx);
    const ady = Math.abs(dy);
    const canPanX = hasHorizontalOverflow(contentSize(), visibleViewport());
    if (!canPanX) {
      if (drag.hScroller && adx > ady * AXIS_LOCK_RATIO && canScrollHorizontally(drag.hScroller, dx)) {
        drag.axis = "inner-x";
      } else if (adx > ady * SWIPE_AXIS_RATIO) {
        drag.axis = "x-edge";
      } else {
        drag.axis = "y";
      }
    } else if (ady >= adx * AXIS_LOCK_RATIO) {
      drag.axis = "y";
    } else if (adx >= ady * AXIS_LOCK_RATIO) {
      drag.axis = "x";
    } else {
      drag.axis = "free";
    }
  }
  event.preventDefault();
  if (drag.axis === "inner-x" && drag.hScroller) {
    drag.hScroller.scrollLeft = drag.hScrollStart - dx / Math.max(zoom, 0.1);
    return;
  }
  if (drag.axis === "x-edge") {
    return;
  }
  if (drag.axis === "y") {
    panY = drag.panY + dy;
    paintTransform(true);
    return;
  }
  if (drag.axis === "x") {
    panX = drag.panX + dx;
    paintTransform(false);
    return;
  }
  panX = drag.panX + dx;
  panY = drag.panY + dy;
  paintTransform(true);
}

function onTransformTouchEnd(event: TouchEvent): void {
  if (event.type === "touchcancel") {
    stopMomentum();
    cancelTapTimer();
    pinch = null;
    drag = null;
    lastTap = null;
    settlePan();
    paintTransform(false);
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
    lastTap = null;
    if (activeDrag.axis === "inner-x" && activeDrag.hScroller) {
      const { vx } = computeVelocity(activeDrag.samples);
      startMomentum(vx / Math.max(zoom, 0.1), 0, activeDrag.hScroller);
      return;
    }
    if (activeDrag.axis === "x-edge") {
      maybeEmitEdgeSwipe(activeDrag);
      settlePan();
      paintTransform(false);
      reportScale(false);
      return;
    }
    const swiped = activeDrag.axis === "x" && maybeEmitEdgeSwipe(activeDrag);
    if (swiped) {
      settlePan();
      paintTransform(false);
      reportScale(false);
      return;
    }
    const b = settledBounds(contentSize(), visibleViewport());
    const overscrolledY = panY > b.maxY + 0.5 || panY < b.minY - 0.5;
    if (overscrolledY) {
      settlePan();
      paintTransform(false);
      reportScale(false);
      return;
    }
    const velocity = computeVelocity(activeDrag.samples);
    const vx = activeDrag.axis === "y" ? 0 : velocity.vx;
    const vy = activeDrag.axis === "x" ? 0 : velocity.vy;
    startMomentum(vx, vy);
    return;
  }
  drag = null;
  if (activeDrag.stoppedMomentum) {
    event.preventDefault();
    suppressClick = true;
    lastTap = null;
    cancelTapTimer();
    reportScale(false);
    return;
  }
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

function onNativeScroll(): void {
  if (!inNativeScroll) return;
  panX = 0;
  panY = -currentScrollY();
  if (annotate && (hovered || annotated)) drawAnnotate();
  cancelScrollReportTimer();
  scrollReportTimer = window.setTimeout(() => {
    scrollReportTimer = 0;
    if (inNativeScroll) reportScale(false);
  }, NATIVE_SCROLL_REPORT_MS);
}

window.addEventListener("scroll", onNativeScroll, { passive: true });
window.addEventListener("scrollend", () => {
  if (!inNativeScroll) return;
  cancelScrollReportTimer();
  panX = 0;
  panY = -currentScrollY();
  reportScale(false);
}, { passive: true });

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

function recoverGestureState(): void {
  interactHeld = false;
  interactPointer = false;
  nativeTouch = null;
  cancelTapTimer();
  stopMomentum();
  if (!inNativeScroll && (drag || pinch)) {
    drag = null;
    pinch = null;
    settlePan();
    paintTransform(false);
    reportScale(false);
  }
}

window.addEventListener("blur", recoverGestureState);
document.addEventListener("visibilitychange", () => {
  if (document.hidden) recoverGestureState();
});

function report(): void {
  const height = refreshContentMetrics().height;
  if (Math.abs(height - lastHeight) < 1) return;
  lastHeight = height;
  postRuntime({ type: "size", height });
}

function start(): void {
  if (document.documentElement) {
    document.documentElement.style.overflowX = "hidden";
    document.documentElement.style.overscrollBehaviorX = "none";
  }
  if (document.body) {
    document.body.style.overflowX = "hidden";
    document.body.style.overscrollBehaviorX = "none";
  }
  setTouchListeners("transform");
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
  lastHeight = refreshContentMetrics().height;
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
