import { PAGE_ZOOM_MAX, PAGE_ZOOM_MIN, PROTOCOL_MARK } from "../../../shared/canvas/runtime-constants";
import {
  asElement,
  buildSelectionChain,
  clamp,
  createHandshake,
  createMotionStateController,
  cssPath,
  extractElementText,
  handleInteractClick,
  hideProtoRibbon as hideSharedProtoRibbon,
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
const ZOOM_STOPS = [0.25, 0.33, 0.5, 0.67, 0.75, 0.85, 1, 1.25, 1.5, 2, 2.5, 3, 4] as const;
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
  'a, button, input, textarea, select, option, label, summary, details, [role="button"], [role="link"], [role="tab"], [role="menuitem"], [role="switch"], [role="checkbox"], [role="radio"], [role="option"], [tabindex]:not([tabindex="-1"]), [contenteditable]:not([contenteditable="false"]), [data-dc-link], [onclick]';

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
let currentViewMode: "phone" | "desktop" = "phone";
let logicalDesignWidth = 0;
let logicalDesignHeight = 0;
let hostFitScale = 0;
let appliedLogicalWidth = false;
let hostAllowsNativeScroll = false;
let inNativeScroll = false;
let listenerMode: "none" | "native" | "transform" = "none";
let lastScaleReport = 0;
let lastReportedGesturing = false;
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
let annotateMoveRaf = 0;
let pendingAnnotateMove: { x: number; y: number; mod: boolean } | null = null;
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

interface MediaListLike {
  mediaText: string;
}
interface MediaRuleLike {
  media?: MediaListLike | null;
  cssRules?: ArrayLike<unknown> | null;
}

const originalMediaText: {
  get(key: object): string | undefined;
  set(key: object, value: string): unknown;
  has(key: object): boolean;
} = typeof WeakMap === "function" ? new WeakMap<object, string>() : new Map<object, string>();

function splitTopLevelCommas(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "(") depth += 1;
    else if (ch === ")" && depth > 0) depth -= 1;
    else if (ch === "," && depth === 0) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(text.slice(start));
  return parts;
}

function parseMediaLengthPx(raw: string): number | null {
  const m = /^\s*(\d+(?:\.\d+)?|\.\d+)\s*(px|em|rem)?\s*$/i.exec(raw);
  if (!m) return null;
  const value = Number(m[1]);
  if (!Number.isFinite(value)) return null;
  const unit = (m[2] || "").toLowerCase();
  if (!unit) return value === 0 ? 0 : null;
  return unit === "px" ? value : value * 16;
}

function compareMediaOp(a: number, op: string, b: number): boolean {
  if (op === "<=") return a <= b;
  if (op === "<") return a < b;
  if (op === ">=") return a >= b;
  if (op === ">") return a > b;
  if (op === "=") return Math.abs(a - b) < 0.5;
  return false;
}

function evalWidthClause(inner: string, widthPx: number): boolean | null {
  const trimmed = inner.trim();
  const colon = /^(min-width|max-width|width|min-inline-size|max-inline-size|inline-size)\s*:\s*(.+)$/i.exec(trimmed);
  if (colon) {
    const px = parseMediaLengthPx(colon[2]!);
    if (px === null) return null;
    const prop = colon[1]!.toLowerCase();
    if (prop === "min-width" || prop === "min-inline-size") return widthPx >= px;
    if (prop === "max-width" || prop === "max-inline-size") return widthPx <= px;
    return Math.abs(widthPx - px) < 0.5;
  }
  const between = /^([^<>=:]+?)\s*(<=|>=|<|>|=)\s*(?:width|inline-size)\s*(<=|>=|<|>|=)\s*([^<>=:]+?)$/i.exec(trimmed);
  if (between) {
    const left = parseMediaLengthPx(between[1]!);
    const right = parseMediaLengthPx(between[4]!);
    if (left === null || right === null) return null;
    return compareMediaOp(left, between[2]!, widthPx) && compareMediaOp(widthPx, between[3]!, right);
  }
  const leftFeat = /^(?:width|inline-size)\s*(<=|>=|<|>|=)\s*([^<>=:]+?)$/i.exec(trimmed);
  if (leftFeat) {
    const px = parseMediaLengthPx(leftFeat[2]!);
    if (px === null) return null;
    return compareMediaOp(widthPx, leftFeat[1]!, px);
  }
  const rightFeat = /^([^<>=:]+?)\s*(<=|>=|<|>|=)\s*(?:width|inline-size)$/i.exec(trimmed);
  if (rightFeat) {
    const px = parseMediaLengthPx(rightFeat[1]!);
    if (px === null) return null;
    return compareMediaOp(px, rightFeat[2]!, widthPx);
  }
  return null;
}

/**
 * Rewrites CSS `@media` / `matchMedia` viewport-width conditions against a logical desktop width
 * while keeping non-width features (`prefers-reduced-motion`, `print`, etc.) completely untouched.
 */
function rewriteMediaQueryForWidth(mediaText: string, widthPx: number): string {
  if (!mediaText || !(widthPx > 0)) return mediaText;
  const branches = splitTopLevelCommas(mediaText);
  let anyChanged = false;
  const rewritten = branches.map((rawBranch) => {
    const branch = rawBranch.trim();
    if (!branch) return rawBranch;
    let touched = false;
    let hasUnsatisfied = false;
    const hasNotOr = /\b(?:not|or)\b/i.test(branch);
    const replaced = branch.replace(/\(([^()]+)\)/g, (full, inner: string) => {
      const result = evalWidthClause(inner, widthPx);
      if (result === null) return full;
      touched = true;
      if (result) return "(min-width: 0px)";
      hasUnsatisfied = true;
      return "(min-width: 999999px)";
    });
    if (!touched) return rawBranch;
    anyChanged = true;
    if (hasUnsatisfied && !hasNotOr) return "not all";
    return replaced;
  });
  if (!anyChanged) return mediaText;
  return rewritten.map((part) => part.trim()).join(", ");
}

function isMediaRule(rule: unknown): rule is MediaRuleLike & { media: MediaListLike } {
  if (!rule || typeof rule !== "object") return false;
  if (typeof CSSMediaRule !== "undefined" && rule instanceof CSSMediaRule) return true;
  const candidate = rule as MediaRuleLike;
  return Boolean(candidate.media && typeof candidate.media === "object" && typeof candidate.media.mediaText === "string");
}

function walkMediaRules(rules: ArrayLike<unknown> | null | undefined, desktopWidth: number | null): void {
  if (!rules) return;
  for (let i = 0; i < rules.length; i += 1) {
    const rule = rules[i];
    if (!rule || typeof rule !== "object") continue;
    if (isMediaRule(rule)) {
      if (desktopWidth !== null && desktopWidth > 0) {
        if (!originalMediaText.has(rule)) {
          originalMediaText.set(rule, rule.media.mediaText);
        }
        const orig = originalMediaText.get(rule)!;
        const next = rewriteMediaQueryForWidth(orig, desktopWidth);
        if (rule.media.mediaText !== next) {
          try {
            rule.media.mediaText = next;
          } catch {
            /* ignore read-only media list */
          }
        }
      } else if (originalMediaText.has(rule)) {
        const orig = originalMediaText.get(rule)!;
        if (rule.media.mediaText !== orig) {
          try {
            rule.media.mediaText = orig;
          } catch {
            /* ignore read-only media list */
          }
        }
      }
    }
    const nested = (rule as MediaRuleLike).cssRules;
    if (nested && nested.length > 0) {
      walkMediaRules(nested, desktopWidth);
    }
  }
}

const CSS_MEDIA_RE = /\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|@media(?=\s|\()([^{}]+)\{/gi;

function rewriteCssTextMediaQueries(css: string, desktopWidth: number): string {
  if (!css || !/@media\b/i.test(css)) return css;
  return css.replace(CSS_MEDIA_RE, (full, prelude?: string) => {
    if (prelude === undefined) return full;
    const next = rewriteMediaQueryForWidth(prelude, desktopWidth);
    return next === prelude ? full : `@media ${next} {`;
  });
}

function syncDesktopMediaQueries(): void {
  const desktopWidth = currentViewMode === "desktop" && logicalDesignWidth > 0 ? logicalDesignWidth : null;
  if (typeof document.querySelectorAll === "function") {
    const styles = document.querySelectorAll("style");
    for (let i = 0; i < styles.length; i += 1) {
      const el = styles[i];
      if (!el || isOurs(el)) continue;
      const cur = el.textContent ?? "";
      if (desktopWidth !== null) {
        if (!originalMediaText.has(el)) originalMediaText.set(el, cur);
        const orig = originalMediaText.get(el)!;
        const next = rewriteCssTextMediaQueries(orig, desktopWidth);
        if (cur !== next) el.textContent = next;
      } else if (originalMediaText.has(el)) {
        const orig = originalMediaText.get(el)!;
        if (cur !== orig) el.textContent = orig;
      }
    }
  }
  const sheets = document.styleSheets;
  if (!sheets) return;
  for (let i = 0; i < sheets.length; i += 1) {
    const sheet = sheets[i];
    if (!sheet) continue;
    try {
      walkMediaRules(sheet.cssRules, desktopWidth);
    } catch {
      /* ignore cross-origin stylesheet SecurityError */
    }
  }
}

const origMatchMedia = typeof window.matchMedia === "function" ? window.matchMedia.bind(window) : null;
if (origMatchMedia) {
  window.matchMedia = function patchedMatchMedia(query: string): MediaQueryList {
    const rewritten =
      currentViewMode === "desktop" && logicalDesignWidth > 0
        ? rewriteMediaQueryForWidth(String(query || ""), logicalDesignWidth)
        : query;
    return origMatchMedia(rewritten);
  };
}

/** Applies or clears the desktop logical width on `document.body` and syncs `@media` width evaluation. */
function applyLogicalLayoutWidth(): void {
  const body = document.body;
  if (body) {
    if (currentViewMode === "desktop" && logicalDesignWidth > 0) {
      body.style.width = `${logicalDesignWidth}px`;
      body.style.minWidth = `${logicalDesignWidth}px`;
      appliedLogicalWidth = true;
    } else if (appliedLogicalWidth && currentViewMode === "phone") {
      body.style.width = "";
      body.style.minWidth = "";
      appliedLogicalWidth = false;
    }
  }
  syncDesktopMediaQueries();
}

/** Reads layout dimensions once outside hot touch/rAF loops to guarantee zero layout thrashing. */
function refreshContentMetrics(): { width: number; height: number } {
  const body = document.body;
  if (!body) {
    cachedContentW = 0;
    cachedContentH = 0;
    return { width: 0, height: 0 };
  }
  const rawWidth = body.offsetWidth > 0 ? body.offsetWidth : body.scrollWidth;
  const width = currentViewMode === "desktop" && logicalDesignWidth > 0 ? Math.max(logicalDesignWidth, rawWidth) : rawWidth;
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
  if (!hostAllowsNativeScroll || currentViewMode === "desktop") return false;
  if (Math.abs(zoom - 1) >= 0.01) return false;
  return !hasHorizontalOverflow(contentSize(), visibleViewport());
}

/** True when 1-finger drag should pan freely in 2D and never trigger edge-swipe page flips. */
function isFree2DPanMode(): boolean {
  if (currentViewMode === "desktop") return true;
  if (zoom > fitZoom() + 0.02) return true;
  return hasHorizontalOverflow(contentSize(), visibleViewport());
}

/** Lowest zoom reachable by pinch or `−` button (allows phone zoom-out overview down to 0.5x and desktop wide fits). */
function minAllowedZoom(): number {
  const fit = fitZoom();
  if (currentViewMode === "phone" && hostAllowsNativeScroll) {
    return Math.max(ZOOM_MIN, Math.min(0.5, fit));
  }
  return Math.max(ZOOM_MIN, Math.min(0.25, fit * 0.85));
}

function stepZoomScale(current: number, direction: 1 | -1): number {
  const minZoom = minAllowedZoom();
  const fit = fitZoom();
  const candidates = new Set<number>([minZoom, ZOOM_MAX]);
  if (fit >= minZoom && fit <= ZOOM_MAX) candidates.add(Number(fit.toFixed(3)));
  for (let i = 0; i < ZOOM_STOPS.length; i += 1) {
    const stop = ZOOM_STOPS[i]!;
    if (stop >= minZoom - 0.001 && stop <= ZOOM_MAX + 0.001) {
      candidates.add(clamp(stop, minZoom, ZOOM_MAX));
    }
  }
  const sorted = Array.from(candidates).sort((a, b) => a - b);
  const eps = 0.015;
  if (direction > 0) {
    for (let i = 0; i < sorted.length; i += 1) {
      if (sorted[i]! > current + eps) return sorted[i]!;
    }
    return ZOOM_MAX;
  }
  for (let i = sorted.length - 1; i >= 0; i -= 1) {
    if (sorted[i]! < current - eps) return sorted[i]!;
  }
  return minZoom;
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

/** Fits artboard into viewport without enlarging above 100% (honoring fixed-height `hostFitScale` / `logicalDesignHeight`). */
function fitZoom(): number {
  if (hostFitScale > 0) return hostFitScale;
  const content = contentSize();
  const viewport = visibleViewport();
  if (!(viewport.width > 0)) return 1;
  const designW = currentViewMode === "desktop" && logicalDesignWidth > 0 ? logicalDesignWidth : content.width;
  if (!(designW > 0)) return 1;
  if (currentViewMode === "desktop" && logicalDesignHeight > 0 && viewport.height > 0) {
    return Math.max(ZOOM_MIN, Math.min(1, viewport.width / designW, viewport.height / logicalDesignHeight));
  }
  return Math.max(ZOOM_MIN, Math.min(1, viewport.width / designW));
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
    html.style.touchAction = "pan-y";
    (html.style as unknown as Record<string, string>).webkitOverflowScrolling = "touch";
  }
  if (body) {
    body.style.overflowX = "hidden";
    body.style.overflowY = "";
    body.style.overscrollBehavior = "";
    body.style.overscrollBehaviorX = "none";
    body.style.touchAction = "pan-y";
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
    body.style.touchAction = "none";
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
    document.removeEventListener("touchmove", onNativeTouchMove, true);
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
    // Non-passive touchstart/touchmove lets 2-finger pinch call preventDefault() reliably on iOS/Android
    // while 1-finger touches return immediately without preventDefault() so native vertical scroll stays smooth.
    document.addEventListener("touchstart", onNativeTouchStart, { capture: true, passive: false });
    document.addEventListener("touchmove", onNativeTouchMove, { capture: true, passive: false });
    document.addEventListener("touchend", onNativeTouchEnd, { capture: true, passive: false });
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
  paintTransform(false);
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

function finalizeTransformToNativeIfEligible(): boolean {
  if (hostAllowsNativeScroll && currentViewMode === "phone" && Math.abs(zoom - 1) < 0.03) {
    zoom = 1;
  }
  if (shouldUseNativeScroll()) {
    enterNativeScrollMode(Math.max(0, Math.round(-panY)));
    reportScale(false);
    return true;
  }
  return false;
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
    reportScale(false, true);
    momentumId = scheduleFrame(stepMomentum);
  } else {
    momentumVx = 0;
    momentumVy = 0;
    if (!finalizeTransformToNativeIfEligible()) {
      settlePan();
      paintTransform(false);
      reportScale(false);
    }
  }
}

function startMomentum(vx: number, vy: number, scroller: HTMLElement | null = null): void {
  stopMomentum();
  const speed = scroller ? Math.abs(vx) : Math.hypot(vx, vy);
  if (!(speed >= MOMENTUM_MIN_SPEED)) {
    if (!scroller) {
      if (!finalizeTransformToNativeIfEligible()) {
        settlePan();
        paintTransform(false);
        reportScale(false);
      }
    }
    return;
  }
  momentumVx = clamp(vx, -MOMENTUM_MAX_SPEED, MOMENTUM_MAX_SPEED);
  momentumVy = scroller ? 0 : clamp(vy, -MOMENTUM_MAX_SPEED, MOMENTUM_MAX_SPEED);
  momentumScroller = scroller;
  momentumLastTime = nowMs();
  if (!scroller) {
    reportScale(false);
  }
  momentumId = scheduleFrame(stepMomentum);
}

function reportScale(active: boolean, throttled = false): void {
  const now = Date.now();
  // Never throttle gesture start/end transitions (false <-> true) so the host freezes/unfreezes scrollEnabled immediately.
  if (active === lastReportedGesturing && (active || throttled) && now - lastScaleReport < 60) return;
  lastScaleReport = now;
  lastReportedGesturing = active;
  const reportedPan = inNativeScroll ? { x: 0, y: -currentScrollY() } : { x: panX, y: panY };
  const message: Record<string, unknown> = {
    type: "page-scale",
    scale: zoom,
    pan: reportedPan,
    gesturing: active,
  };
  if (active) message.active = true;
  postRuntime(message);
}

function cancelTapTimer(): void {
  if (!tapTimer) return;
  window.clearTimeout(tapTimer);
  tapTimer = 0;
}

function isInteractiveTapTarget(el: EventTarget | null): boolean {
  const start = asElement(el);
  if (!start || isOurs(start)) return false;
  if (parseLinkTarget(start, isOurs)) return true;
  if (typeof start.closest === "function" && start.closest(INTERACTIVE_TAP_SELECTOR)) return true;
  for (let node: Element | null = start; node && node !== document.body && node !== document.documentElement; node = node.parentElement) {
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
  const node = asElement(el);
  if (!node) return false;
  return node === hoverBox || node === pickBox || (typeof node.hasAttribute === "function" && node.hasAttribute("data-dc-annotate"));
}

/** Hides redundant top-level multi-page prototype ribbons so the mobile chrome never doubles navigation. */
function hideProtoRibbon(): void {
  hideSharedProtoRibbon(isOurs);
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

function applyZoomAroundCenter(
  targetScale: number,
  options: { center?: boolean; minFloor?: number } = {},
): void {
  stopMomentum();
  refreshContentMetrics();
  const prevZoom = zoom;
  const wasNative = inNativeScroll;
  const prevScrollY = wasNative ? currentScrollY() : 0;
  if (wasNative) {
    panX = 0;
    panY = -prevScrollY;
  }
  const floor = options.minFloor ?? minAllowedZoom();
  const nextScale = clamp(targetScale, floor, ZOOM_MAX);
  const viewport = visibleViewport();
  const cx = viewport.width / 2;
  const cy = viewport.height / 2;
  const pointX = (cx - panX) / Math.max(prevZoom, 0.05);
  const pointY = (cy - panY) / Math.max(prevZoom, 0.05);

  zoom = nextScale;
  if (options.center === true) {
    if (shouldUseNativeScroll()) {
      enterNativeScrollMode(0);
      reportScale(false);
      return;
    }
    if (wasNative) exitNativeToTransform(prevScrollY);
    else {
      applyTransformModeStyles();
      setTouchListeners("transform");
    }
    centerPan();
    settlePan();
    paintTransform(false);
    reportScale(false);
    return;
  }

  const nextPanX = cx - pointX * zoom;
  const nextPanY = cy - pointY * zoom;
  if (shouldUseNativeScroll()) {
    enterNativeScrollMode(Math.max(0, Math.round(-nextPanY)));
    reportScale(false);
    return;
  }
  if (wasNative) {
    exitNativeToTransform(prevScrollY);
  } else {
    applyTransformModeStyles();
    setTouchListeners("transform");
  }
  panX = nextPanX;
  panY = nextPanY;
  settlePan();
  paintTransform(false);
  reportScale(false);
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
  if (message.type === "grayscale") {
    const enabled = message.enabled === true;
    if (document.documentElement) {
      document.documentElement.style.filter = enabled ? "grayscale(100%)" : "";
    }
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
  if (message.type === "zoom-in") {
    const explicit = typeof message.scale === "number" && Number.isFinite(message.scale) ? message.scale : null;
    applyZoomAroundCenter(explicit ?? stepZoomScale(zoom, 1));
    return;
  }
  if (message.type === "zoom-out") {
    const explicit = typeof message.scale === "number" && Number.isFinite(message.scale) ? message.scale : null;
    applyZoomAroundCenter(explicit ?? stepZoomScale(zoom, -1));
    return;
  }
  if (message.type === "zoom-reset") {
    refreshContentMetrics();
    const explicit =
      typeof message.scale === "number" && Number.isFinite(message.scale) && message.scale >= ZOOM_MIN
        ? clamp(message.scale, ZOOM_MIN, ZOOM_MAX)
        : null;
    const targetScale = explicit ?? (currentViewMode === "phone" ? 1 : fitZoom());
    applyZoomAroundCenter(targetScale, { center: true, minFloor: ZOOM_MIN });
    return;
  }
  if (message.type === "zoom-set") {
    const scale = typeof message.scale === "number" && Number.isFinite(message.scale) ? message.scale : zoom;
    applyZoomAroundCenter(scale, { center: message.center === true, minFloor: ZOOM_MIN });
    return;
  }
  if (message.type === "set-view-mode") {
    if (message.viewMode === "phone" || message.viewMode === "desktop") {
      currentViewMode = message.viewMode;
    }
    if (typeof message.designWidth === "number" && message.designWidth > 0) {
      logicalDesignWidth = message.designWidth;
    } else if (currentViewMode === "phone") {
      logicalDesignWidth = 0;
    }
    if (typeof message.designHeight === "number" && message.designHeight > 0) {
      logicalDesignHeight = message.designHeight;
    } else {
      logicalDesignHeight = 0;
    }
    if (typeof message.fitScale === "number" && Number.isFinite(message.fitScale) && message.fitScale > 0) {
      hostFitScale = clamp(message.fitScale, ZOOM_MIN, 1);
    } else {
      hostFitScale = 0;
    }
    const viewport = message.viewport as { width?: unknown; height?: unknown } | undefined;
    if (viewport && typeof viewport.width === "number" && viewport.width > 0) viewWidth = viewport.width;
    if (viewport && typeof viewport.height === "number" && viewport.height > 0) viewHeight = viewport.height;
    if (typeof message.nativeScroll === "boolean") hostAllowsNativeScroll = message.nativeScroll;
    applyLogicalLayoutWidth();
    refreshContentMetrics();
    const explicit = typeof message.scale === "number" && Number.isFinite(message.scale) ? message.scale : null;
    const targetScale = explicit ?? (currentViewMode === "phone" ? 1 : fitZoom());
    applyZoomAroundCenter(targetScale, { center: true, minFloor: ZOOM_MIN });
    return;
  }
  if (message.type !== "page-zoom") return;
  if (handshake.state.hostRev >= 2 && handshake.state.hostCaps.indexOf("page-zoom") < 0) return;
  const prevViewMode = currentViewMode;
  if (message.viewMode === "phone" || message.viewMode === "desktop") {
    currentViewMode = message.viewMode;
  }
  if (typeof message.designWidth === "number" && message.designWidth > 0) {
    logicalDesignWidth = message.designWidth;
  } else if (currentViewMode === "phone") {
    logicalDesignWidth = 0;
  }
  if (typeof message.designHeight === "number" && message.designHeight > 0) {
    logicalDesignHeight = message.designHeight;
  } else if ("designHeight" in message || currentViewMode === "phone") {
    logicalDesignHeight = 0;
  }
  if (typeof message.fitScale === "number" && Number.isFinite(message.fitScale) && message.fitScale > 0) {
    hostFitScale = clamp(message.fitScale, ZOOM_MIN, 1);
  } else if ("fitScale" in message || prevViewMode !== currentViewMode) {
    hostFitScale = 0;
  }
  const viewport = message.viewport as { width?: unknown; height?: unknown } | undefined;
  if (viewport && typeof viewport.width === "number" && viewport.width > 0) viewWidth = viewport.width;
  if (viewport && typeof viewport.height === "number" && viewport.height > 0) viewHeight = viewport.height;
  if (typeof message.nativeScroll === "boolean") hostAllowsNativeScroll = message.nativeScroll;
  applyLogicalLayoutWidth();
  refreshContentMetrics();

  if ((pinch !== null || drag !== null) && message.preservePan === true) {
    return;
  }

  let scale = typeof message.scale === "number" && Number.isFinite(message.scale) ? message.scale : Number.NaN;
  if (!(scale >= ZOOM_MIN)) scale = ZOOM_MIN;
  if (scale > ZOOM_MAX) scale = ZOOM_MAX;

  const restorePanRaw = message.pan as { x?: unknown; y?: unknown } | undefined;
  const restorePan =
    restorePanRaw &&
    typeof restorePanRaw.x === "number" &&
    Number.isFinite(restorePanRaw.x) &&
    typeof restorePanRaw.y === "number" &&
    Number.isFinite(restorePanRaw.y)
      ? { x: restorePanRaw.x, y: restorePanRaw.y }
      : null;

  const prevZoom = zoom;
  const wasNative = inNativeScroll;
  const prevScrollY = wasNative ? currentScrollY() : 0;
  stopMomentum();
  zoom = scale;

  if (shouldUseNativeScroll()) {
    if (wasNative && message.preservePan === true && !restorePan) {
      // Already scrolling natively — leave user's scroll position untouched.
      return;
    }
    const targetScrollY = restorePan
      ? Math.max(0, Math.round(-restorePan.y))
      : message.center === true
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

  if (restorePan) {
    panX = restorePan.x;
    panY = restorePan.y;
    settlePan();
  } else if (message.preservePan === true) {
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
    let node: Element | null = asElement(el);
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
    if (zoom < 0.95) {
      const pointY = (clientY - panY) / Math.max(zoom, 0.1);
      zoom = 1;
      panX = 0;
      panY = clientY - pointY * zoom;
      if (shouldUseNativeScroll()) {
        enterNativeScrollMode(Math.max(0, Math.round(-panY)));
        reportScale(false);
        return;
      }
      centerPan();
    } else if (zoom < 1.5) {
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
  } else if (Math.abs(zoom - fit) < 0.03 || zoom < fit) {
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
  const minZoom = minAllowedZoom();
  zoom = clamp(pinch.scale * ratio, minZoom, ZOOM_MAX);
  panX = mid.x - pinch.anchorX * zoom;
  panY = mid.y - pinch.anchorY * zoom;
  paintTransform(false);
  reportScale(true);
}

function endPinch(): void {
  if (!pinch) return;
  pinch = null;
  if (finalizeTransformToNativeIfEligible()) return;
  settlePan();
  paintTransform(false);
  reportScale(false);
}

function maybeEmitEdgeSwipe(finished: { x: number; y: number; curX: number; curY: number; panX: number }): boolean {
  if (annotate || isFree2DPanMode()) return false;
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

/** Non-passive native-scroll touchstart: zero blocking on 1-finger vertical scroll; intercepts 2-finger pinch immediately. */
function onNativeTouchStart(event: TouchEvent): void {
  suppressClick = false;
  cancelTapTimer();
  if (event.touches.length >= 2) {
    event.preventDefault();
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

/** Zero-overhead 1-finger fast path; blocks native pinch theft if 2 fingers move before touchstart switched modes. */
function onNativeTouchMove(event: TouchEvent): void {
  if (event.touches.length < 2) return;
  event.preventDefault();
  const sy = currentScrollY();
  exitNativeToTransform(sy);
  beginPinch(event.touches);
  movePinch(event.touches);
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

  if (!annotate && !isFree2DPanMode() && Math.abs(dx) > SWIPE_MIN_DX && Math.abs(dx) > Math.abs(dy) * SWIPE_AXIS_RATIO && scrollDelta < 16) {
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
    event.preventDefault();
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
    const free2D = isFree2DPanMode();
    const canPanX = hasHorizontalOverflow(contentSize(), visibleViewport());
    if (free2D) {
      // Desktop / zoomed / wide layouts pan freely in all 2D directions (no rigid axis lock, no accidental edge swipes).
      if (!canPanX && drag.hScroller && adx > ady * AXIS_LOCK_RATIO && canScrollHorizontally(drag.hScroller, dx)) {
        drag.axis = "inner-x";
      } else {
        drag.axis = "free";
      }
    } else if (drag.hScroller && adx > ady * AXIS_LOCK_RATIO && canScrollHorizontally(drag.hScroller, dx)) {
      drag.axis = "inner-x";
    } else if (adx > ady * SWIPE_AXIS_RATIO) {
      drag.axis = "x-edge";
    } else {
      drag.axis = "y";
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
    reportScale(true, true);
    return;
  }
  if (drag.axis === "x") {
    panX = drag.panX + dx;
    paintTransform(false);
    reportScale(true, true);
    return;
  }
  panX = drag.panX + dx;
  panY = drag.panY + dy;
  paintTransform(true);
  reportScale(true, true);
}

function onTransformTouchEnd(event: TouchEvent): void {
  if (event.type === "touchcancel") {
    stopMomentum();
    cancelTapTimer();
    pinch = null;
    drag = null;
    lastTap = null;
    if (!finalizeTransformToNativeIfEligible()) {
      settlePan();
      paintTransform(false);
      reportScale(false);
    }
    return;
  }
  if (event.touches.length >= 2) return;
  if (pinch) {
    event.preventDefault();
    lastTap = null;
    if (event.touches.length === 1) {
      const t0 = event.touches[0]!;
      pinch = null;
      // Seamlessly hand off from 2-finger pinch to 1-finger pan with zero jump and gesturing kept true.
      drag = {
        x: t0.clientX,
        y: t0.clientY,
        curX: t0.clientX,
        curY: t0.clientY,
        panX,
        panY,
        active: true,
        axis: isFree2DPanMode() ? "free" : "y",
        target: event.target,
        hScroller: null,
        hScrollStart: 0,
        stoppedMomentum: false,
        samples: [{ t: nowMs(), x: t0.clientX, y: t0.clientY }],
      };
      reportScale(true, true);
      return;
    }
    endPinch();
    return;
  }
  if (event.touches.length > 0) return;
  const activeDrag = drag;
  if (!activeDrag) return;
  const now = Date.now();
  lastTouchEndAt = now;
  if (activeDrag.active) {
    event.preventDefault();
    drag = null;
    lastTap = null;
    if (activeDrag.axis === "inner-x" && activeDrag.hScroller) {
      if (lastReportedGesturing) reportScale(false);
      const { vx } = computeVelocity(activeDrag.samples);
      startMomentum(vx / Math.max(zoom, 0.1), 0, activeDrag.hScroller);
      return;
    }
    if (activeDrag.axis === "x-edge") {
      maybeEmitEdgeSwipe(activeDrag);
      if (!finalizeTransformToNativeIfEligible()) {
        settlePan();
        paintTransform(false);
        reportScale(false);
      }
      return;
    }
    const swiped = activeDrag.axis === "x" && maybeEmitEdgeSwipe(activeDrag);
    if (swiped) {
      if (!finalizeTransformToNativeIfEligible()) {
        settlePan();
        paintTransform(false);
        reportScale(false);
      }
      return;
    }
    const b = settledBounds(contentSize(), visibleViewport());
    const overscrolledY = panY > b.maxY + 0.5 || panY < b.minY - 0.5;
    if (overscrolledY) {
      settlePan();
      paintTransform(false);
      if (activeDrag.axis === "free") {
        const velocity = computeVelocity(activeDrag.samples);
        if (Math.abs(velocity.vx) >= MOMENTUM_MIN_SPEED) {
          startMomentum(velocity.vx, 0);
          return;
        }
      }
      if (!finalizeTransformToNativeIfEligible()) {
        reportScale(false);
      }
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

function flushAnnotateMove(): void {
  annotateMoveRaf = 0;
  const pending = pendingAnnotateMove;
  pendingAnnotateMove = null;
  if (!pending || !annotate || drag || pinch) return;
  if (pending.mod) {
    if (hovered) {
      hovered = null;
      drawAnnotate();
    }
    return;
  }
  if (interactHeld) interactHeld = false;
  const el = target(document.elementFromPoint(pending.x, pending.y));
  if (el === hovered) return;
  hovered = el;
  drawAnnotate();
}

document.addEventListener("pointermove", (event) => {
  if (!annotate || drag || pinch) return;
  pendingAnnotateMove = {
    x: event.clientX,
    y: event.clientY,
    mod: Boolean(event.metaKey || event.ctrlKey),
  };
  if (!annotateMoveRaf) annotateMoveRaf = scheduleFrame(flushAnnotateMove);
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
  const blockNativePinch = (event: Event) => {
    event.preventDefault();
  };
  document.addEventListener("gesturestart", blockNativePinch, { passive: false });
  document.addEventListener("gesturechange", blockNativePinch, { passive: false });
  hideProtoRibbon();
  handshake.sendHello();
  if (window.ResizeObserver) {
    const observer = new ResizeObserver(report);
    observer.observe(document.documentElement);
    if (document.body) observer.observe(document.body);
  }
  if (window.MutationObserver && document.body) {
    let mutTimer = 0;
    let pendingChildList = false;
    const triggerMutation = (hasChildList: boolean) => {
      if (hasChildList) pendingChildList = true;
      if (mutTimer) return;
      mutTimer = window.setTimeout(() => {
        mutTimer = 0;
        const shouldCleanRibbon = pendingChildList;
        pendingChildList = false;
        if (shouldCleanRibbon) hideProtoRibbon();
        report();
      }, 200);
    };
    new MutationObserver((records) => {
      let hasChildList = false;
      let relevant = false;
      for (let i = 0; i < records.length; i += 1) {
        const r = records[i]!;
        if (isOurs(r.target)) continue;
        relevant = true;
        if (r.type === "childList" && r.addedNodes.length > 0) hasChildList = true;
      }
      if (!relevant) return;
      triggerMutation(hasChildList);
    }).observe(document.body, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ["class", "hidden", "open"],
    });
  }
  lastHeight = refreshContentMetrics().height;
  postRuntime({ type: "ready", height: lastHeight });
  window.addEventListener("load", () => {
    if (currentViewMode === "desktop" && logicalDesignWidth > 0) {
      syncDesktopMediaQueries();
    }
    hideProtoRibbon();
    report();
  });
  try { document.fonts?.ready?.then(() => report(), () => {}); } catch { /* ignore */ }
  window.addEventListener("resize", report);
}

if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start);
else start();
