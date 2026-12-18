import {
  PAGE_ZOOM_MAX,
  PAGE_ZOOM_MIN,
  PROTOCOL_MARK,
  RUNTIME_REV,
  type FromRuntime,
  fromRuntimeSchema,
} from "../../shared/canvas/runtime-protocol";
import { DESIGN_CSP, escapeScript } from "./runtime";

/**
 * The scale that shows a whole artboard inside the viewer: whichever of its two sides runs out of
 * room first. Never above 100%: fitting shrinks a page, it does not blow a small one up.
 */
export function fitScale(frameWidth: number, frameHeight: number, viewportWidth: number, viewportHeight: number): number {
  if (!(frameWidth > 0) || !(frameHeight > 0) || !(viewportWidth > 0) || !(viewportHeight > 0)) return 1;
  // The runtime refuses a scale under its own floor, so never ask for one the page cannot show.
  return Math.max(PAGE_ZOOM_MIN, Math.min(1, viewportWidth / frameWidth, viewportHeight / frameHeight));
}

/**
 * The read-only runtime the phone's viewer injects into an artboard: it reports the page height,
 * turns clicks on links and `data-dc-link` elements into `navigate`, and moves the page itself.
 * Two fingers zoom and pan; one finger pans once it has clearly moved, and stays untouched below
 * that so a tap still reaches its link or input. The page is an unbounded canvas: it pans in any
 * direction and zooms around the fingers' midpoint, and a double tap toggles 100% and fitted.
 * Editing tools, pins, tweaks and gestures for the canvas stay on the desktop runtime.
 * Plain JavaScript in a string, as in `runtime.ts`: the iframe has no bundler helpers.
 */
export const PREVIEW_SOURCE = String.raw`(function () {
  "use strict";
  var MARK = ${JSON.stringify(PROTOCOL_MARK)};
  var REV = ${RUNTIME_REV};
  // The host decides the scale that fits the phone's card; these are the protocol's own bounds.
  var ZOOM_MIN = ${PAGE_ZOOM_MIN};
  var ZOOM_MAX = ${PAGE_ZOOM_MAX};
  // What this read-only runtime offers the host; the host answers hello with what it offers back.
  var CAPS = ["page-zoom"];
  // 0 until the host's welcome arrives; 1 is a v1 host that never sends one.
  var hostRev = 0;
  var hostCaps = [];
  var lastHeight = -1;

  // How far a finger travels before the gesture is a pan and no longer a tap.
  var DRAG_THRESHOLD = 6;
  // The page's zoom: a transform on the body, so its layout is never rebuilt.
  var zoom = 1;
  var panX = 0;
  var panY = 0;
  // The canvas has no edge; this only keeps a transform far from the precision that breaks drawing.
  var PAN_LIMIT = 1e7;
  // How far and how long apart two taps are still one double tap.
  var DOUBLE_TAP_MS = 300;
  var DOUBLE_TAP_PX = 30;
  // The part of the phone's card that shows this page, in this frame's pixels; 0 uses the window.
  var viewWidth = 0;
  var viewHeight = 0;
  var lastScaleReport = 0;
  // Annotate mode: a tap that stays a tap names the element under it, and the host writes a comment.
  var annotate = false;
  // The element under the pointer and the last one picked, each outlined over the page.
  var hovered = null;
  var annotated = null;
  var hoverBox = null;
  var pickBox = null;

  function post(message) {
    message.mark = MARK;
    try { window.parent.postMessage(message, "*"); } catch (e) {}
  }

  function clamp(value, min, max) {
    return value < min ? min : value > max ? max : value;
  }

  /** The page's laid-out size, which the transform does not change. */
  function contentSize() {
    var body = document.body;
    if (!body) return { width: 0, height: 0 };
    return {
      width: Math.max(body.offsetWidth, body.scrollWidth),
      height: Math.max(body.offsetHeight, body.scrollHeight),
    };
  }

  function visibleViewport() {
    return {
      width: viewWidth > 0 ? viewWidth : window.innerWidth,
      height: viewHeight > 0 ? viewHeight : window.innerHeight,
    };
  }

  /** Holds a pan inside a range every engine can still draw; there is no edge to stop at. */
  function limitPan(offset) {
    return offset < -PAN_LIMIT ? -PAN_LIMIT : offset > PAN_LIMIT ? PAN_LIMIT : offset;
  }

  /** The scale that shows the page whole, never above 100%: fitting shrinks, it does not enlarge. */
  function fitZoom() {
    var content = contentSize();
    var viewport = visibleViewport();
    if (!(content.width > 0) || !(content.height > 0) || !(viewport.width > 0) || !(viewport.height > 0)) return 1;
    return Math.max(ZOOM_MIN, Math.min(1, viewport.width / content.width, viewport.height / content.height));
  }

  /** Puts the content in the middle of what the viewer shows at the current zoom. */
  function centerPan() {
    var content = contentSize();
    var viewport = visibleViewport();
    panX = (viewport.width - content.width * zoom) / 2;
    panY = (viewport.height - content.height * zoom) / 2;
  }

  function applyZoom() {
    var body = document.body;
    if (!body) return;
    panX = limitPan(panX);
    panY = limitPan(panY);
    body.style.transformOrigin = "0 0";
    body.style.transform = "translate(" + panX + "px, " + panY + "px) scale(" + zoom + ")";
    // The viewer shows a window onto the page, so the page itself never scrolls away under a finger.
    document.documentElement.style.overflow = "hidden";
    // The viewer owns every gesture inside the page: pans, pinches and the taps it lets through.
    document.documentElement.style.touchAction = "none";
    body.style.overflow = "hidden";
    drawAnnotate();
  }

  /** Tells the host the scale it should show; a drag reports at most every 60 ms, its end always. */
  function reportScale(active) {
    var now = Date.now();
    if (active && now - lastScaleReport < 60) return;
    lastScaleReport = now;
    var message = { type: "page-scale", scale: zoom, pan: { x: panX, y: panY } };
    if (active) message.active = true;
    post(message);
  }

  // ---- Annotate -----------------------------------------------------------------------------

  function isOurs(el) {
    if (!el || !el.hasAttribute) return false;
    return el === hoverBox || el === pickBox || el.hasAttribute("data-dc-annotate");
  }

  /** One outline box over the page: fixed, in the page's own pixels, so the body transform carries it. */
  function outlineBox(name) {
    var box = document.querySelector("[data-dc-annotate='" + name + "']");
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

  function placeBox(box, el) {
    if (!box) return;
    if (!el || !el.isConnected) {
      box.style.display = "none";
      return;
    }
    var r = el.getBoundingClientRect();
    box.style.display = "block";
    box.style.left = ((r.left - panX) / zoom) + "px";
    box.style.top = ((r.top - panY) / zoom) + "px";
    box.style.width = (r.width / zoom) + "px";
    box.style.height = (r.height / zoom) + "px";
  }

  function drawAnnotate() {
    if (!annotate) return;
    hoverBox = outlineBox("hover");
    pickBox = outlineBox("pick");
    placeBox(hoverBox, hovered);
    placeBox(pickBox, annotated);
  }

  function setAnnotate(on) {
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

  function cssPath(el) {
    var parts = [];
    var node = el;
    while (node && node.nodeType === 1 && node !== document.body && node !== document.documentElement) {
      if (node.id && document.querySelectorAll("#" + CSS.escape(node.id)).length === 1) {
        parts.unshift("#" + CSS.escape(node.id));
        return parts.join(" > ");
      }
      var tag = node.tagName.toLowerCase();
      var index = 1;
      var sibling = node.previousElementSibling;
      while (sibling) {
        if (sibling.tagName === node.tagName) index++;
        sibling = sibling.previousElementSibling;
      }
      parts.unshift(tag + ":nth-of-type(" + index + ")");
      node = node.parentElement;
    }
    parts.unshift("body");
    return parts.join(" > ");
  }

  function clip(text, max) {
    var flat = String(text || "").replace(/\s+/g, " ").trim();
    return flat.length > max ? flat.slice(0, max) : flat;
  }

  /** The nearest element the agent named, so a comment lands on the piece it belongs to. */
  function target(el) {
    if (!el || el.nodeType !== 1 || isOurs(el)) return null;
    if (el === document.documentElement) return null;
    var named = el.closest ? el.closest("[data-dc-id]") : null;
    if (named && named !== document.documentElement) return named;
    return el;
  }

  /** What the host turns into a comment anchor: the element's name and its box in the page's pixels. */
  function describeAnchor(el) {
    var r = el.getBoundingClientRect();
    var info = {
      path: cssPath(el),
      tag: el.tagName.toLowerCase(),
      text: clip(el.innerText || el.textContent, 100),
      html: String(el.outerHTML || "").slice(0, 600),
      rect: {
        x: (r.left - panX) / zoom,
        y: (r.top - panY) / zoom,
        width: r.width / zoom,
        height: r.height / zoom
      }
    };
    var dcId = el.getAttribute("data-dc-id");
    if (dcId) info.dcId = dcId.slice(0, 120);
    return info;
  }

  function viewRect(el) {
    var r = el.getBoundingClientRect();
    return { x: r.left, y: r.top, width: r.width, height: r.height };
  }

  /** Names the element at a point in the viewport and sends it to the host as the next comment. */
  function pickAt(clientX, clientY) {
    var el = target(document.elementFromPoint(clientX, clientY));
    if (!el) return;
    annotated = el;
    hovered = null;
    drawAnnotate();
    var anchor = describeAnchor(el);
    post({ type: "pick", picked: anchor, anchor: anchor, viewport: viewRect(el) });
  }

  window.addEventListener("message", function (event) {
    if (event.source !== window.parent) return;
    var message = event.data;
    if (!message || message.mark !== MARK) return;
    if (message.type === "welcome") {
      hostRev = typeof message.rev === "number" && message.rev >= 1 ? message.rev : 1;
      hostCaps = Array.isArray(message.caps) ? message.caps.filter(function (name) { return typeof name === "string"; }) : [];
      return;
    }
    if (message.type === "annotate") {
      setAnnotate(message.on === true);
      return;
    }
    if (message.type !== "page-zoom") return;
    // A v2 host that does not list page-zoom does not size a frame for a scale we would apply.
    if (hostRev >= 2 && hostCaps.indexOf("page-zoom") < 0) return;
    var viewport = message.viewport;
    if (viewport && typeof viewport.width === "number" && viewport.width > 0) viewWidth = viewport.width;
    if (viewport && typeof viewport.height === "number" && viewport.height > 0) viewHeight = viewport.height;
    var scale = typeof message.scale === "number" && isFinite(message.scale) ? message.scale : NaN;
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

  var pinch = null;
  // The one-finger gesture in flight, before it is known to be a pan.
  var drag = null;
  // A pan has moved the page: the click that ends it belongs to the gesture, not to a link.
  var suppressClick = false;
  // The last tap that stayed a tap, and when: two of them close together toggle the zoom.
  var lastTap = null;

  /** Double tap: 100% around the tapped point, or the whole page centered when it is fitted. */
  function toggleZoomAt(clientX, clientY) {
    var fit = fitZoom();
    if (fit < 1 && Math.abs(zoom - fit) < 0.005) {
      var pointX = (clientX - panX) / zoom;
      var pointY = (clientY - panY) / zoom;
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

  function touchDistance(a, b) {
    var dx = a.clientX - b.clientX;
    var dy = a.clientY - b.clientY;
    return Math.sqrt(dx * dx + dy * dy);
  }

  function touchMidpoint(a, b) {
    return { x: (a.clientX + b.clientX) / 2, y: (a.clientY + b.clientY) / 2 };
  }

  function beginPinch(touches) {
    var mid = touchMidpoint(touches[0], touches[1]);
    pinch = {
      scale: zoom,
      distance: touchDistance(touches[0], touches[1]),
      // The content point under the midpoint, which stays there while the fingers move and spread.
      anchorX: (mid.x - panX) / zoom,
      anchorY: (mid.y - panY) / zoom
    };
    lastTap = null;
    reportScale(true);
  }

  function movePinch(touches) {
    var mid = touchMidpoint(touches[0], touches[1]);
    var spread = touchDistance(touches[0], touches[1]);
    var ratio = pinch.distance > 0 && spread > 0 ? spread / pinch.distance : 1;
    zoom = clamp(pinch.scale * ratio, ZOOM_MIN, ZOOM_MAX);
    // The midpoint's content point does not move, so a drifting midpoint pans while the spread zooms.
    panX = mid.x - pinch.anchorX * zoom;
    panY = mid.y - pinch.anchorY * zoom;
    applyZoom();
    reportScale(true);
  }

  function endPinch() {
    if (!pinch) return;
    pinch = null;
    reportScale(false);
  }

  // One finger stays with the page until it has clearly moved; two fingers are always a pinch.
  document.addEventListener("touchstart", function (event) {
    suppressClick = false;
    if (event.touches.length >= 2) {
      drag = null;
      event.preventDefault();
      beginPinch(event.touches);
      return;
    }
    drag = { x: event.touches[0].clientX, y: event.touches[0].clientY, panX: panX, panY: panY, active: false };
  }, { capture: true, passive: false });

  document.addEventListener("touchmove", function (event) {
    if (event.touches.length >= 2) {
      if (!pinch) beginPinch(event.touches);
      event.preventDefault();
      movePinch(event.touches);
      return;
    }
    if (!drag || pinch) return;
    var dx = event.touches[0].clientX - drag.x;
    var dy = event.touches[0].clientY - drag.y;
    if (!drag.active) {
      if (dx * dx + dy * dy < DRAG_THRESHOLD * DRAG_THRESHOLD) return;
      drag.active = true;
      // From here the gesture is a pan, so the click it would end in is not a tap on the page.
      suppressClick = true;
    }
    event.preventDefault();
    panX = drag.panX + dx;
    panY = drag.panY + dy;
    applyZoom();
  }, { capture: true, passive: false });

  function lift(event) {
    if (event.touches.length >= 2) return;
    if (pinch) {
      event.preventDefault();
      endPinch();
      lastTap = null;
    }
    if (!drag) return;
    // A pan ends without a click of its own; a tap is the page's, and was never intercepted.
    if (drag.active) {
      event.preventDefault();
      reportScale(false);
      lastTap = null;
    } else if (event.touches.length === 0) {
      var touch = event.changedTouches && event.changedTouches[0];
      // A tap in annotate mode names its element instead of following a link or starting a gesture.
      if (annotate && touch) {
        event.preventDefault();
        suppressClick = true;
        lastTap = null;
        drag = null;
        pickAt(touch.clientX, touch.clientY);
        return;
      }
      var now = Date.now();
      var close = touch && lastTap && now - lastTap.time < DOUBLE_TAP_MS &&
        Math.abs(touch.clientX - lastTap.x) < DOUBLE_TAP_PX &&
        Math.abs(touch.clientY - lastTap.y) < DOUBLE_TAP_PX;
      if (touch && close) {
        // The taps were the gesture; the click they would deliver is not a tap on the page.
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

  // Nothing on a phone hovers, but a trackpad or a mouse in a mobile-sized window does.
  document.addEventListener("pointermove", function (event) {
    if (!annotate || drag || pinch) return;
    var el = target(document.elementFromPoint(event.clientX, event.clientY));
    if (el === hovered) return;
    hovered = el;
    drawAnnotate();
  }, true);

  document.addEventListener("pointerleave", function () {
    if (!annotate || !hovered) return;
    hovered = null;
    drawAnnotate();
  }, true);

  function pageHeight() {
    return contentSize().height;
  }

  /** Links jump between pages of the design; the host shows the page or artboard they name. */
  document.addEventListener("click", function (event) {
    // The click that closes a pan is the gesture's, not a tap: swallow it before the page sees it.
    if (suppressClick) {
      suppressClick = false;
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    // A mouse or a synthetic click picks the element too; a tap was already taken at touchend.
    if (annotate) {
      event.preventDefault();
      event.stopPropagation();
      pickAt(event.clientX, event.clientY);
      return;
    }
    var clicked = event.target;
    if (!clicked || !clicked.closest) return;
    if (clicked.closest("input,textarea,select,option,[contenteditable]")) return;
    var link = clicked.closest("[data-dc-link],a[href]");
    if (!link) return;
    var dcLink = link.getAttribute("data-dc-link");
    var destination = dcLink === null ? link.getAttribute("href") || "" : dcLink;
    var file = /^(?:\.\/)?([A-Za-z0-9][A-Za-z0-9._-]*\.html)(?:[?#].*)?$/.exec(destination);
    if (file) {
      event.preventDefault();
      post({ type: "navigate", file: file[1] });
      return;
    }
    if (dcLink === null) return;
    var artboard = /^[a-z0-9][a-z0-9-]{0,62}$/.exec(dcLink.trim());
    if (!artboard) return;
    event.preventDefault();
    post({ type: "navigate", artboard: artboard[0] });
  }, true);

  function report() {
    var height = pageHeight();
    if (Math.abs(height - lastHeight) < 1) return;
    lastHeight = height;
    post({ type: "size", height: height });
  }

  function start() {
    post({ type: "hello", rev: REV, caps: CAPS });
    // A host that does not answer is v1: ready and navigate keep working as they always have.
    setTimeout(function () {
      if (hostRev === 0) {
        hostRev = 1;
        hostCaps = [];
      }
    }, 300);
    if (window.ResizeObserver) {
      var observer = new ResizeObserver(report);
      observer.observe(document.documentElement);
      if (document.body) observer.observe(document.body);
    }
    if (window.MutationObserver && document.body) {
      new MutationObserver(report).observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true });
    }
    lastHeight = pageHeight();
    post({ type: "ready", height: lastHeight });
    window.addEventListener("resize", report);
    setInterval(report, 1000);
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start);
  else start();
})();`;

/**
 * The artboard document for the viewer: the CSP first, then the preview runtime, then the page itself.
 * The CSP is the canvas's, so a page behaves the same there and on the phone.
 */
export function previewHtml(html: string): string {
  const head = `<meta http-equiv="Content-Security-Policy" content="${DESIGN_CSP}"><script>${escapeScript(PREVIEW_SOURCE)}</script>`;
  const headTag = /<head\b[^>]*>/i.exec(html);
  if (headTag) {
    const at = headTag.index + headTag[0].length;
    return `${html.slice(0, at)}${head}${html.slice(at)}`;
  }
  const htmlTag = /<html\b[^>]*>/i.exec(html);
  if (htmlTag) {
    const at = htmlTag.index + htmlTag[0].length;
    return `${html.slice(0, at)}<head>${head}</head>${html.slice(at)}`;
  }
  const doctype = /^\s*<!doctype[^>]*>/i.exec(html);
  const at = doctype ? doctype[0].length : 0;
  return `${html.slice(0, at)}<head>${head}</head>${html.slice(at)}`;
}

/**
 * A message from a previewed artboard, validated in full: a design's own scripts post to the same
 * window, so anything else is dropped.
 */
export function parseRuntimeMessage(value: unknown): FromRuntime | null {
  if (typeof value !== "object" || value === null) return null;
  if (!("mark" in value) || value.mark !== PROTOCOL_MARK) return null;
  const parsed = fromRuntimeSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}
