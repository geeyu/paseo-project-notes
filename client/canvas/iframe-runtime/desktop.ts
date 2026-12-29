import { PROTOCOL_MARK } from "../../../shared/canvas/runtime-constants";
import { COMMENT_CURSOR } from "../cursors";
import {
  buildSelectionChain,
  createHandshake,
  createMotionStateController,
  cssPath,
  extractElementText,
  extractRegionText,
  handleInteractClick,
  hideProtoRibbon,
  neutralizeVh,
  parseLinkTarget,
  postRuntime,
  resolveCommentTarget,
  viewRect,
  type LinkDestination,
  type RectBox,
} from "./shared";

/**
 * Desktop artboard iframe runtime. Compiled by esbuild to a self-contained minified IIFE
 * and injected into `buildSrcdoc()` srcdoc.
 */
interface PinData {
  id: string;
  number: number;
  status: string;
  dcId?: string;
  path?: string;
  rect: RectBox;
}

interface TextTargetData {
  dcId?: string;
  path: number[];
  index: number;
}

interface BasePos {
  kind: "position" | "translate";
  x: number;
  y: number;
}

const handshake = createHandshake(["link-titles", "motion", "dc-state"]);
const motionState = createMotionStateController();
let mode = "preview";
let pins: PinData[] = [];
let selectedId: string | null = null;
let guides = false;
let scale = 1;
let hovered: Element | null = null;
let picked: Element | null = null;
let pickedRegion: RectBox | null = null;
let pickChain: Element[] = [];
let pickIndex = 0;
let lastClickView: { x: number; y: number } | null = null;
let host: HTMLElement | null = null;
let layer: HTMLElement | null = null;
let hoverBox: HTMLElement | null = null;
let pinHoverBox: HTMLElement | null = null;
let pickBox: HTMLElement | null = null;
let marqueeBox: HTMLElement | null = null;
let grid: HTMLElement | null = null;
let selBox: HTMLElement | null = null;
let selected: Element | null = null;
let marquee: {
  startX: number;
  startY: number;
  curX: number;
  curY: number;
  pointerId: number;
  captured: boolean;
  active: boolean;
  rawTarget: EventTarget | null;
} | null = null;
let drag: {
  el: Element | null;
  base: BasePos | null;
  x: number;
  y: number;
  moved: boolean;
  before: Record<string, string> | null;
  refuse: string | null;
} | null = null;
let suppressClick = false;
let pickTimer = 0;
let editing: { span: HTMLSpanElement; before: string; target: TextTargetData } | null = null;
const DIRTY_HOVER = 1;
const DIRTY_PICK = 2;
const DIRTY_PINS = 4;
const DIRTY_GUIDES = 8;
const DIRTY_SIZE = 16;
const DIRTY_OVERLAY = DIRTY_HOVER | DIRTY_PICK | DIRTY_PINS | DIRTY_GUIDES;
const DIRTY_ALL = DIRTY_OVERLAY | DIRTY_SIZE;
let frameQueued = false;
let dirtyFlags = 0;
let lastHeight = -1;
interface PooledPin {
  el: HTMLDivElement;
  pin: PinData;
  status: string;
  selected: boolean;
  number: number;
  left: string;
  top: string;
  transform: string;
}
const pinPool = new Map<string, PooledPin>();
let pendingHoverMove: { target: EventTarget | null; altKey: boolean } | null = null;
let hoverMoveRaf = 0;
let titles: Record<string, string> = Object.create(null);
let hintEl: Element | null = null;
let hintDest: LinkDestination | null = null;
let hintBox: HTMLElement | null = null;
let hintTag: HTMLElement | null = null;
let hostInteractHeld = false;
let localInteractHeld = false;
let interactPointer = false;
let annotatePointer = false;
let nativeScroll = false;
let metaAnnotate = false;
let showPinsInPreview = false;
let hideProtoNav = false;

function isModHeld(): boolean {
  return hostInteractHeld || localInteractHeld;
}

function isInteractActive(): boolean {
  return (mode === "comment" || mode === "move") && !editing && isModHeld();
}

function isTempAnnotate(): boolean {
  return mode === "preview" && metaAnnotate && !editing && isModHeld();
}

function isCommentActive(): boolean {
  return (mode === "comment" && !isInteractActive()) || isTempAnnotate();
}

function isInteractEvent(event: { metaKey?: boolean; ctrlKey?: boolean }): boolean {
  return Boolean(event.metaKey || event.ctrlKey);
}

function setLocalInteract(next: boolean, notifyHost = true): void {
  if (localInteractHeld === next) return;
  localInteractHeld = next;
  if (next) {
    if (mode !== "preview") cancelPick();
    hovered = null;
    if (isTempAnnotate()) {
      hintEl = null;
      hintDest = null;
    }
  } else {
    if (mode === "preview") hovered = null;
    else if (!hostInteractHeld) {
      hintEl = null;
      hintDest = null;
    }
  }
  showToolCursor();
  schedule(DIRTY_HOVER | DIRTY_PINS);
  if (notifyHost) postRuntime({ type: "interact-hold", on: next });
}

function clearInteract(notifyHost = true): void {
  const wasActive = localInteractHeld || hostInteractHeld;
  localInteractHeld = false;
  hostInteractHeld = false;
  if (!wasActive) return;
  if (mode === "preview") {
    hovered = null;
  } else {
    hintEl = null;
    hintDest = null;
  }
  showToolCursor();
  schedule(DIRTY_HOVER | DIRTY_PINS);
  if (notifyHost) postRuntime({ type: "interact-hold", on: false });
}
let touched: Node[] = [];

const COLORS: Record<string, string> = { pending: "#d97757", sent: "#3b82f6", resolved: "#16a34a" };
const PX = /^-?\d+(?:\.\d+)?px$/;

let nativeScrollPrepared = false;

function applyProtoNavVisibility(): boolean {
  return hideProtoRibbon(isOurs, { hide: hideProtoNav, touched });
}

/**
 * In presentation (`nativeScroll`) mode, neutralizes `100vh` rules so sibling headers never trigger
 * an infinite auto-height feedback loop, and applies proto-nav cleanup when `hideProtoNav` is enabled.
 */
function prepareNativeScrollLayout(): void {
  if (!document.body) return;
  if (hideProtoNav) applyProtoNavVisibility();
  neutralizeVh();
  nativeScrollPrepared = true;
}

function pageHeight(): number {
  const d = document.documentElement;
  const b = document.body;
  if (nativeScroll && b) {
    if (!nativeScrollPrepared) prepareNativeScrollLayout();
    let bottom = 0;
    const ch = b.children;
    for (let i = 0; i < ch.length; i += 1) {
      const el = ch[i];
      if (!el || el.tagName === "SCRIPT" || el.tagName === "STYLE" || isOurs(el)) continue;
      const cs = getComputedStyle(el);
      if (cs.display === "none" || cs.position === "fixed") continue;
      const r = el.getBoundingClientRect();
      const mb = parseFloat(cs.marginBottom) || 0;
      const end = r.bottom + window.scrollY + mb;
      if (end > bottom) bottom = end;
    }
    const bs = getComputedStyle(b);
    const pb = parseFloat(bs.paddingBottom) || 0;
    const extra = (parseFloat(bs.paddingTop) || 0) + pb + (parseFloat(bs.borderTopWidth) || 0) + (parseFloat(bs.borderBottomWidth) || 0);
    const contentH = bottom > 0 ? Math.ceil(bottom + pb) : 0;
    const bh = b.scrollHeight;
    const dh = d ? d.scrollHeight : 0;
    if (contentH > 0 && bh <= window.innerHeight + extra + 4 && dh <= window.innerHeight + extra + 4) return contentH;
    return Math.ceil(Math.max(contentH, bh, dh));
  }
  return Math.max(d ? d.scrollHeight : 0, b ? b.scrollHeight : 0, d ? d.offsetHeight : 0);
}

function reportSize(): void {
  const height = pageHeight();
  if (Math.abs(height - lastHeight) < 1) return;
  lastHeight = height;
  postRuntime({ type: "size", height });
}

function isOurs(el: EventTarget | Node | null): boolean {
  if (!(el instanceof Node)) return false;
  return el === host || Boolean(host && host.contains(el));
}

function pageRect(el: Element): RectBox {
  const r = el.getBoundingClientRect();
  return { x: r.left + window.scrollX, y: r.top + window.scrollY, width: r.width, height: r.height };
}

function target(el: EventTarget | null, preferNamed: boolean): Element | null {
  return resolveCommentTarget(el, isOurs, preferNamed);
}

function movable(el: EventTarget | null): Element | null {
  if (!(el instanceof Element) || isOurs(el)) return null;
  const named = el.closest("[data-dc-id]");
  return named && named !== document.documentElement && named !== document.body ? named : null;
}

function positioned(el: Element): boolean {
  const position = getComputedStyle(el).position;
  return position === "absolute" || position === "fixed";
}

function baseOf(el: Element): BasePos | null {
  const cs = getComputedStyle(el);
  if (positioned(el)) {
    const left = parseFloat(cs.left), top = parseFloat(cs.top);
    const htmlEl = el as HTMLElement;
    return { kind: "position", x: Number.isNaN(left) ? htmlEl.offsetLeft : left, y: Number.isNaN(top) ? htmlEl.offsetTop : top };
  }
  const value = cs.translate && cs.translate !== "none" ? cs.translate.split(/\s+/) : [];
  if (value.some((part) => part.includes("%"))) return null;
  return { kind: "translate", x: parseFloat(value[0] || "0") || 0, y: parseFloat(value[1] || "0") || 0 };
}

function styleFor(base: BasePos, dx: number, dy: number): Record<string, string> {
  const x = Math.round(base.x + dx), y = Math.round(base.y + dy);
  return base.kind === "position" ? { left: `${x}px`, top: `${y}px` } : { translate: `${x}px ${y}px` };
}

function inlineOf(el: Element, keys: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {};
  const style = (el as HTMLElement).style;
  for (const key of keys) {
    let value = style.getPropertyValue(key) || "";
    if (key === "translate" && value) {
      const parts = value.split(/\s+/);
      value = parts[0] && PX.test(parts[0]) && (!parts[1] || PX.test(parts[1])) ? `${parts[0]} ${parts[1] || "0px"}` : "";
    } else if (value && !PX.test(value)) {
      value = "";
    }
    out[key] = value;
  }
  return out;
}

function applyStyle(el: Element, style: Record<string, string>): void {
  const targetStyle = (el as HTMLElement).style;
  for (const key of Object.keys(style)) {
    targetStyle.setProperty(key, style[key] ?? "");
  }
}

function reportMove(el: Element, before: Record<string, string> | null, after: Record<string, string>): void {
  postRuntime({ type: "moved", dcId: el.getAttribute("data-dc-id"), before, after });
}

// ---- Text editing ----

function locateText(node: Text): TextTargetData | null {
  const el = node.parentNode;
  if (!(el instanceof Element) || !document.body || !document.body.contains(el)) return null;
  let index = 0;
  for (let c = el.firstChild; c && c !== node; c = c.nextSibling) if (c.nodeType === 3) index++;
  const path: number[] = [];
  let cur: Element = el;
  while (cur !== document.body) {
    const id = cur.getAttribute("data-dc-id");
    if (id && id.length <= 120 && document.querySelectorAll(`[data-dc-id="${CSS.escape(id)}"]`).length === 1) {
      return { dcId: id, path, index };
    }
    const parent = cur.parentElement;
    if (!parent || path.length >= 64) return null;
    path.unshift(Array.prototype.indexOf.call(parent.children, cur));
    cur = parent;
  }
  return { path, index };
}

function findText(targetData: TextTargetData): Text | null {
  let el: Element | null = null;
  try {
    el = targetData.dcId ? document.querySelector(`[data-dc-id="${CSS.escape(targetData.dcId)}"]`) : document.body;
  } catch {
    return null;
  }
  for (let i = 0; el && i < targetData.path.length; i++) {
    const idx = targetData.path[i];
    el = idx !== undefined ? el.children[idx] ?? null : null;
  }
  if (!el) return null;
  let n = 0;
  for (let c = el.firstChild; c; c = c.nextSibling) {
    if (c.nodeType !== 3) continue;
    if (n === targetData.index) return c as Text;
    n++;
  }
  return null;
}

function directTexts(el: Element): Text[] {
  const out: Text[] = [];
  for (let c = el.firstChild; c; c = c.nextSibling) {
    if (c.nodeType === 3 && /\S/.test((c as Text).data)) out.push(c as Text);
  }
  return out;
}

function hitsText(node: Text, x: number, y: number): boolean {
  const range = document.createRange();
  range.selectNodeContents(node);
  const rects = range.getClientRects();
  for (let i = 0; i < rects.length; i++) {
    const r = rects[i]!;
    if (x >= r.left - 2 && x <= r.right + 2 && y >= r.top - 2 && y <= r.bottom + 2) return true;
  }
  return false;
}

function textAt(event: MouseEvent): Text | null {
  let node: Node | null = null;
  const doc = document as Document & {
    caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node } | null;
    caretRangeFromPoint?: (x: number, y: number) => Range | null;
  };
  if (doc.caretPositionFromPoint) {
    const position = doc.caretPositionFromPoint(event.clientX, event.clientY);
    if (position) node = position.offsetNode;
  } else if (doc.caretRangeFromPoint) {
    const range = doc.caretRangeFromPoint(event.clientX, event.clientY);
    if (range) node = range.startContainer;
  }
  if (node && node.nodeType === 3 && /\S/.test((node as Text).data) && hitsText(node as Text, event.clientX, event.clientY)) {
    return node as Text;
  }
  for (
    let el = event.target instanceof Element ? event.target : null;
    el && el !== document.body && el !== document.documentElement;
    el = el.parentElement
  ) {
    const texts = directTexts(el);
    if (texts.length === 1) return texts[0]!;
    if (texts.length > 1) break;
  }
  return null;
}

function editableText(node: Text): true | "no-text" | "svg" {
  const parent = node.parentNode;
  if (!(parent instanceof Element) || isOurs(parent)) return "no-text";
  if (parent.namespaceURI !== "http://www.w3.org/1999/xhtml") return "svg";
  if (parent.closest("script,style,textarea,select,option,title,noscript")) return "no-text";
  return true;
}

function firstText(el: Element): Text | null {
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (/\S/.test((node as Text).data) && editableText(node as Text) === true) return node as Text;
  }
  return null;
}

function cancelPick(): void {
  if (!pickTimer) return;
  window.clearTimeout(pickTimer);
  pickTimer = 0;
}

function startEdit(node: Text): void {
  const why = editableText(node);
  if (why !== true) { postRuntime({ type: "uneditable", reason: why }); return; }
  const targetData = locateText(node);
  if (!targetData) { postRuntime({ type: "uneditable", reason: "no-text" }); return; }
  const span = document.createElement("span");
  span.setAttribute("data-dc-editing", "");
  try { span.contentEditable = "plaintext-only"; } catch { /* fallback below */ }
  if (span.contentEditable !== "plaintext-only") span.contentEditable = "true";
  span.style.cssText = "outline:none;user-select:text;-webkit-user-select:text;";
  span.setAttribute("spellcheck", "false");
  node.parentNode?.replaceChild(span, node);
  span.appendChild(node);
  cancelPick();
  editing = { span, before: node.data, target: targetData };
  selected = null;
  hovered = null;
  picked = null;
  span.addEventListener("blur", () => endEdit(true));
  span.addEventListener("paste", (event) => {
    event.preventDefault();
    const text = event.clipboardData?.getData("text/plain") || "";
    document.execCommand("insertText", false, text.replace(/\s*[\r\n]+\s*/g, " "));
  });
  span.addEventListener("beforeinput", (event) => {
    if (event.inputType === "insertParagraph" || event.inputType === "insertLineBreak") event.preventDefault();
  });
  postRuntime({ type: "editing", on: true });
  try { window.focus(); } catch { /* ignore */ }
  span.focus();
  const selection = window.getSelection();
  if (selection) {
    const all = document.createRange();
    all.selectNodeContents(span);
    selection.removeAllRanges();
    selection.addRange(all);
  }
  schedule(DIRTY_HOVER | DIRTY_PICK);
}

function endEdit(commit: boolean): void {
  const done = editing;
  if (!done) return;
  editing = null;
  let text = commit ? (done.span.textContent ?? "") : done.before;
  if (commit && !done.before.includes("\u00a0")) text = text.replace(/\u00a0/g, " ");
  const node = document.createTextNode(text);
  if (done.span.parentNode) done.span.parentNode.replaceChild(node, done.span);
  window.getSelection()?.removeAllRanges();
  postRuntime({ type: "editing", on: false });
  if (commit && text !== done.before) {
    postRuntime({ type: "text-edited", target: done.target, before: done.before, after: text });
  }
  schedule(DIRTY_HOVER | DIRTY_PICK | DIRTY_SIZE);
}

function inEditor(el: EventTarget | null): boolean {
  return Boolean(editing && el instanceof Node && (el === editing.span || editing.span.contains(el)));
}

function applyTweaks(vars: Record<string, unknown> | null | undefined): void {
  const root = document.documentElement;
  if (!root || !vars) return;
  for (const name of Object.keys(vars)) {
    if (!/^--[A-Za-z0-9_-]{1,60}$/.test(name)) continue;
    const value = String(vars[name] || "");
    if (value) root.style.setProperty(name, value);
    else root.style.removeProperty(name);
  }
}

function describe(el: Element): Record<string, unknown> {
  const info: Record<string, unknown> = {
    path: cssPath(el),
    tag: el.tagName.toLowerCase(),
    text: extractElementText(el, 200),
    html: String(el.outerHTML || "").slice(0, 1200),
    rect: pageRect(el),
  };
  const dcId = el.getAttribute("data-dc-id");
  if (dcId) info.dcId = dcId.slice(0, 120);
  return info;
}

function describeRegion(viewBox: RectBox, pageBox: RectBox, rawTarget: EventTarget | null): Record<string, unknown> {
  const rect: RectBox = {
    x: Math.round(pageBox.x),
    y: Math.round(pageBox.y),
    width: Math.round(pageBox.width),
    height: Math.round(pageBox.height),
  };
  const cx = viewBox.x + viewBox.width / 2;
  const cy = viewBox.y + viewBox.height / 2;
  const centerEl = document.elementFromPoint(cx, cy) ?? (rawTarget instanceof Element ? rawTarget : null);
  const namedAncestor = centerEl && !isOurs(centerEl) ? centerEl.closest("[data-dc-id]") : null;
  const dcId = namedAncestor?.getAttribute("data-dc-id")?.slice(0, 120);
  const context = dcId
    ? `[data-dc-id="${dcId}"]`
    : centerEl && !isOurs(centerEl) && centerEl !== document.documentElement && centerEl !== document.body
      ? centerEl.tagName.toLowerCase()
      : "page";
  return {
    path: `region@${context} (${rect.x},${rect.y} ${rect.width}x${rect.height})`,
    tag: "region",
    text: extractRegionText(viewBox, isOurs, 200),
    html: `<!-- region ${context}: ${rect.x},${rect.y} ${rect.width}x${rect.height} -->`,
    rect,
  };
}

function popoverViewportFor(el: Element, clickPoint: { x: number; y: number } | null): RectBox {
  const r = viewRect(el);
  if (clickPoint && (r.width > 420 || r.height > 260)) {
    const x = Math.min(Math.max(clickPoint.x - 12, r.x), Math.max(r.x, r.x + r.width - 24));
    const y = Math.min(Math.max(clickPoint.y - 12, r.y), Math.max(r.y, r.y + r.height - 24));
    return { x, y, width: 24, height: 24 };
  }
  return r;
}

function emitPick(el: Element): void {
  postRuntime({
    type: "pick",
    picked: describe(el),
    viewport: popoverViewportFor(el, lastClickView),
    canExpand: pickIndex + 1 < pickChain.length,
    canShrink: pickIndex > 0,
  });
}

function findPinElement(pin: PinData): Element | null {
  let el: Element | null = null;
  try {
    if (pin.dcId) el = document.querySelector(`[data-dc-id="${CSS.escape(pin.dcId)}"]`);
    if (!el && pin.path) el = document.querySelector(pin.path);
  } catch {
    el = null;
  }
  return el;
}

function ensureLayer(): void {
  if (layer || !document.documentElement) return;
  host = document.createElement("design-canvas-overlay");
  host.style.cssText = "position:absolute;left:0;top:0;width:0;height:0;z-index:2147483647;pointer-events:none;";
  const root: ParentNode = host.attachShadow ? host.attachShadow({ mode: "closed" }) : host;
  const style = document.createElement("style");
  style.textContent = [
    ".box{position:absolute;pointer-events:none;border-radius:3px;box-sizing:border-box;display:none}",
    ".hover{border:1.5px solid #d97757;background:rgba(217,119,87,.08)}",
    ".pin-hover{border:1.5px dashed #d97757;background:rgba(217,119,87,.10)}",
    ".pick{border:2px solid #d97757;background:rgba(217,119,87,.12)}",
    ".pick.region{border-style:dashed;background:rgba(217,119,87,.11)}",
    ".marquee{border:2px dashed #d97757;background:rgba(217,119,87,.14)}",
    ".hover.move{border-color:#0d99ff;background:transparent}",
    ".sel{border:1.5px solid #0d99ff;border-radius:0}",
    ".sel i{position:absolute;width:8px;height:8px;margin:-4px 0 0 -4px;background:#fff;border:1.5px solid #0d99ff;box-sizing:border-box}",
    ".sel.text{border-radius:2px}.sel.text i{display:none}",
    ".sel i:nth-child(1){left:0;top:0}.sel i:nth-child(2){left:100%;top:0}.sel i:nth-child(3){left:0;top:100%}.sel i:nth-child(4){left:100%;top:100%}",
    ".pin{position:absolute;width:24px;height:24px;margin:-12px 0 0 -12px;border-radius:12px 12px 12px 2px;",
    "color:#fff;font:600 12px/24px system-ui,sans-serif;text-align:center;pointer-events:auto;cursor:pointer;",
    "box-shadow:0 1px 3px rgba(0,0,0,.35);border:1.5px solid #fff;box-sizing:border-box;user-select:none}",
    ".pin.resolved{opacity:.55}",
    ".hint{position:absolute;pointer-events:none;display:none;box-sizing:border-box;z-index:1;",
    "border:2px solid #0d99ff;background:rgba(13,153,255,.10);border-radius:3px}",
    ".hint-tag{position:absolute;pointer-events:none;display:none;max-width:320px;overflow:hidden;text-overflow:ellipsis;",
    "padding:2px 6px;border-radius:4px;background:#0d99ff;color:#fff;font:600 11px/16px system-ui,sans-serif;",
    "white-space:nowrap;transform-origin:0 100%}",
    ".grid{position:fixed;inset:0;pointer-events:none;display:none;",
    "background-image:linear-gradient(to right,rgba(217,119,87,.18) 1px,transparent 1px),",
    "linear-gradient(to bottom,rgba(217,119,87,.18) 1px,transparent 1px);background-size:8px 8px}",
  ].join("");
  root.appendChild(style);
  grid = document.createElement("div");
  grid.className = "grid";
  hoverBox = document.createElement("div");
  hoverBox.className = "box hover";
  pinHoverBox = document.createElement("div");
  pinHoverBox.className = "box pin-hover";
  pickBox = document.createElement("div");
  pickBox.className = "box pick";
  marqueeBox = document.createElement("div");
  marqueeBox.className = "box marquee";
  hintBox = document.createElement("div");
  hintBox.className = "hint";
  hintTag = document.createElement("div");
  hintTag.className = "hint-tag";
  selBox = document.createElement("div");
  selBox.className = "box sel";
  for (let h = 0; h < 4; h++) selBox.appendChild(document.createElement("i"));
  layer = document.createElement("div");
  root.appendChild(grid);
  root.appendChild(selBox);
  root.appendChild(hoverBox);
  root.appendChild(pinHoverBox);
  root.appendChild(pickBox);
  root.appendChild(marqueeBox);
  root.appendChild(hintBox);
  root.appendChild(hintTag);
  root.appendChild(layer);
  document.documentElement.appendChild(host);
}

function place(box: HTMLElement | null, rect: RectBox | null, border: number): void {
  if (!box) return;
  if (!rect) { box.style.display = "none"; return; }
  box.style.display = "block";
  box.style.borderWidth = `${border * scale}px`;
  box.style.left = `${rect.x}px`;
  box.style.top = `${rect.y}px`;
  box.style.width = `${rect.width}px`;
  box.style.height = `${rect.height}px`;
}

function renderPinsLayer(showPins: boolean): void {
  if (!layer) return;
  if (!showPins) {
    if (layer.style.display !== "none") layer.style.display = "none";
    return;
  }
  if (layer.style.display !== "") layer.style.display = "";
  const maxX = document.documentElement.clientWidth || window.innerWidth;
  const inset = 14 * scale;
  const wanted = new Set<string>();

  for (const pin of pins) {
    wanted.add(pin.id);
    const el = findPinElement(pin);
    const rect = el ? pageRect(el) : pin.rect;
    const isSel = pin.id === selectedId;
    const left = `${Math.min(Math.max(rect.x + rect.width, inset), maxX - inset)}px`;
    const top = `${Math.max(rect.y, inset)}px`;
    const transform = `scale(${scale * (isSel ? 1.25 : 1)})`;

    let pooled = pinPool.get(pin.id);
    if (!pooled) {
      const dot = document.createElement("div");
      const entry: PooledPin = {
        el: dot,
        pin,
        status: "",
        selected: !isSel,
        number: -1,
        left: "",
        top: "",
        transform: "",
      };
      dot.addEventListener("pointerenter", () => {
        if (!pinHoverBox) return;
        const curPin = entry.pin;
        const liveEl = findPinElement(curPin);
        const liveRect = liveEl ? pageRect(liveEl) : curPin.rect;
        pinHoverBox.style.borderStyle = curPin.path?.startsWith("region@") ? "dashed" : "solid";
        place(pinHoverBox, liveRect, 1.5);
      });
      dot.addEventListener("pointerleave", () => {
        place(pinHoverBox, null, 1.5);
      });
      dot.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        place(pinHoverBox, null, 1.5);
        postRuntime({ type: "pin", id: entry.pin.id, viewport: viewRect(dot) });
      });
      layer.appendChild(dot);
      pinPool.set(pin.id, entry);
      pooled = entry;
    } else {
      pooled.pin = pin;
    }

    if (pooled.status !== pin.status || pooled.selected !== isSel) {
      pooled.status = pin.status;
      pooled.selected = isSel;
      pooled.el.className = `pin${isSel ? " selected" : ""}${pin.status === "resolved" ? " resolved" : ""}`;
      pooled.el.style.background = COLORS[pin.status] || COLORS.pending!;
    }
    if (pooled.transform !== transform) {
      pooled.transform = transform;
      pooled.el.style.transform = transform;
    }
    if (pooled.left !== left) {
      pooled.left = left;
      pooled.el.style.left = left;
    }
    if (pooled.top !== top) {
      pooled.top = top;
      pooled.el.style.top = top;
    }
    if (pooled.number !== pin.number) {
      pooled.number = pin.number;
      pooled.el.textContent = String(pin.number);
      pooled.el.title = `#${pin.number}`;
    }
  }

  for (const [id, entry] of pinPool) {
    if (!wanted.has(id)) {
      entry.el.remove();
      pinPool.delete(id);
    }
  }
}

function render(): void {
  frameQueued = false;
  const dirty = dirtyFlags;
  dirtyFlags = 0;
  if (!dirty) return;
  ensureLayer();
  if (!layer || !grid || !hoverBox || !pinHoverBox || !pickBox || !marqueeBox || !selBox || !hintBox || !hintTag) return;

  const preview = mode === "preview";
  const interact = isInteractActive();
  const tempAnnotate = isTempAnnotate();
  const commenting = isCommentActive();

  if (dirty & DIRTY_GUIDES) {
    grid.style.display = guides && !preview ? "block" : "none";
  }

  if (dirty & DIRTY_HOVER) {
    const hovering = (commenting || (mode === "move" && !interact)) && hovered && hovered.isConnected && hovered !== selected && !drag && !marquee?.active && !editing;
    hoverBox.className = `box hover${mode === "move" && !commenting ? " move" : ""}`;
    place(hoverBox, hovering ? pageRect(hovered!) : null, 1.5);

    if (marquee && marquee.active) {
      const x1 = Math.min(marquee.startX, marquee.curX) + window.scrollX;
      const y1 = Math.min(marquee.startY, marquee.curY) + window.scrollY;
      const w = Math.abs(marquee.curX - marquee.startX);
      const h = Math.abs(marquee.curY - marquee.startY);
      place(marqueeBox, { x: x1, y: y1, width: w, height: h }, 2);
    } else {
      place(marqueeBox, null, 2);
    }

    const boxed = editing ? editing.span : (mode === "move" || mode === "comment") && selected && selected.isConnected ? selected : null;
    selBox.className = `box sel${editing ? " text" : ""}`;
    place(selBox, boxed ? pageRect(boxed) : null, 1.5);
    if (boxed) {
      for (let c = 0; c < selBox.children.length; c++) {
        (selBox.children[c] as HTMLElement).style.transform = `scale(${scale})`;
      }
    }

    const hintRect = ((preview && !tempAnnotate) || interact) && hintEl && hintEl.isConnected && !drag && !editing ? pageRect(hintEl) : null;
    place(hintBox, hintRect, 2);
    if (hintRect && hintDest) {
      const above = hintRect.y >= 24 * scale;
      const label = titles[hintDest.key];
      hintTag.textContent = `\u2192 ${typeof label === "string" && label ? label : hintDest.label}`;
      hintTag.style.display = "block";
      hintTag.style.transform = `scale(${scale})`;
      hintTag.style.transformOrigin = above ? "0 100%" : "0 0";
      hintTag.style.left = `${hintRect.x}px`;
      hintTag.style.top = `${above ? hintRect.y - 22 * scale : hintRect.y + hintRect.height + 2}px`;
    } else {
      hintTag.style.display = "none";
    }
  }

  if (dirty & DIRTY_PICK) {
    const selectedPin = !picked && !pickedRegion && selectedId
      ? pins.find((pin) => pin.id === selectedId) ?? null
      : null;
    if (pickedRegion) {
      pickBox.className = "box pick region";
      place(pickBox, pickedRegion, 2);
    } else if (picked && picked.isConnected) {
      pickBox.className = "box pick";
      place(pickBox, pageRect(picked), 2);
    } else if (selectedPin) {
      const pinEl = findPinElement(selectedPin);
      const pinRect = pinEl ? pageRect(pinEl) : selectedPin.rect;
      pickBox.className = selectedPin.path?.startsWith("region@") ? "box pick region" : "box pick";
      place(pickBox, pinRect, 1.5);
    } else {
      pickBox.className = "box pick";
      place(pickBox, null, 2);
    }
  }

  if (dirty & DIRTY_PINS) {
    place(pinHoverBox, null, 1.5);
    renderPinsLayer(!preview || showPinsInPreview || tempAnnotate);
  }

  if (dirty & DIRTY_SIZE) {
    reportSize();
  }
}

function showToolCursor(): void {
  const html = document.documentElement;
  if (!html) return;
  if (!document.querySelector("style[data-dc-cursor]")) {
    const style = document.createElement("style");
    style.setAttribute("data-dc-cursor", "");
    style.textContent =
      `html[data-dc-tool="comment"]:not([data-dc-interact]), html[data-dc-tool="comment"]:not([data-dc-interact]) * { cursor: ${COMMENT_CURSOR} !important; }` +
      `html[data-dc-tool="move"]:not([data-dc-interact]), html[data-dc-tool="move"]:not([data-dc-interact]) * { cursor: default !important; }` +
      `html[data-dc-tool] [data-dc-editing], html[data-dc-tool] [data-dc-editing] * { cursor: text !important; }`;
    (document.head || html).appendChild(style);
  }
  html.setAttribute("data-dc-tool", isTempAnnotate() ? "comment" : mode);
  if (isInteractActive()) html.setAttribute("data-dc-interact", "1");
  else html.removeAttribute("data-dc-interact");
}

function schedule(flags = DIRTY_OVERLAY): void {
  dirtyFlags |= flags;
  if (frameQueued) return;
  frameQueued = true;
  requestAnimationFrame(render);
}

function editable(el: EventTarget | null): boolean {
  return Boolean(el instanceof Element && el.closest("input,textarea,select,[contenteditable=''],[contenteditable='true']"));
}

function canScroll(el: EventTarget | null, dx: number, dy: number): boolean {
  for (let node = el instanceof Element ? el : null; node; node = node.parentElement) {
    if (isOurs(node)) return false;
    const style = getComputedStyle(node);
    const scroller = node === document.documentElement || node === document.body;
    const y = scroller || /(auto|scroll|overlay)/.test(style.overflowY);
    const x = scroller || /(auto|scroll|overlay)/.test(style.overflowX);
    if (y && dy > 0 && node.scrollTop + node.clientHeight < node.scrollHeight - 1) return true;
    if (y && dy < 0 && node.scrollTop > 0) return true;
    if (x && dx > 0 && node.scrollLeft + node.clientWidth < node.scrollWidth - 1) return true;
    if (x && dx < 0 && node.scrollLeft > 0) return true;
  }
  const se = document.scrollingElement || document.documentElement;
  if (dy > 0 && window.scrollY + window.innerHeight < se.scrollHeight - 1) return true;
  if (dy < 0 && window.scrollY > 0) return true;
  return false;
}

window.addEventListener("message", (event) => {
  if (event.source !== window.parent) return;
  const data = event.data as Record<string, unknown> | null;
  if (!data || data.mark !== PROTOCOL_MARK) return;
  if (data.type === "welcome") {
    handshake.onWelcome(data);
    return;
  } else if (data.type === "motion") {
    motionState.applyMotion(data);
    return;
  } else if (data.type === "dc-state-sync") {
    motionState.syncState(data.state);
    return;
  } else if (data.type === "mode") {
    cancelPick();
    mode = typeof data.mode === "string" && ["move", "hand", "comment", "preview"].includes(data.mode) ? data.mode : "preview";
    hovered = null;
    hintEl = null;
    hintDest = null;
    if (mode !== "move" && mode !== "comment") { selected = null; drag = null; marquee = null; picked = null; pickedRegion = null; pickChain = []; pickIndex = 0; endEdit(true); }
    else if (mode !== "move") { drag = null; marquee = null; }
    showToolCursor();
    schedule(DIRTY_OVERLAY);
  } else if (data.type === "set-style") {
    const styled = typeof data.dcId === "string" ? document.querySelector(`[data-dc-id="${CSS.escape(data.dcId)}"]`) : null;
    if (styled && data.style && typeof data.style === "object") applyStyle(styled, data.style as Record<string, string>);
    schedule(DIRTY_HOVER | DIRTY_PICK | DIRTY_PINS | DIRTY_SIZE);
  } else if (data.type === "set-text") {
    const textNode = data.target ? findText(data.target as TextTargetData) : null;
    if (textNode && typeof data.text === "string") textNode.data = data.text;
    schedule(DIRTY_HOVER | DIRTY_PICK | DIRTY_PINS | DIRTY_SIZE);
  } else if (data.type === "tweaks") {
    applyTweaks(data.vars as Record<string, unknown>);
    schedule(DIRTY_PINS | DIRTY_PICK | DIRTY_SIZE);
  } else if (data.type === "pins") {
    pins = Array.isArray(data.pins) ? (data.pins as PinData[]) : [];
    selectedId = typeof data.selectedId === "string" ? data.selectedId : null;
    schedule(DIRTY_PINS | DIRTY_PICK);
  } else if (data.type === "guides") {
    guides = Boolean(data.on);
    schedule(DIRTY_GUIDES);
  } else if (data.type === "zoom") {
    scale = typeof data.zoom === "number" && data.zoom > 0 ? 1 / data.zoom : 1;
    schedule(DIRTY_HOVER | DIRTY_PICK | DIRTY_PINS);
  } else if (data.type === "clear-selection") {
    cancelPick();
    picked = null;
    pickedRegion = null;
    pickChain = [];
    pickIndex = 0;
    marquee = null;
    selected = null;
    endEdit(true);
    schedule(DIRTY_HOVER | DIRTY_PICK);
  } else if (data.type === "pick-step") {
    if ((mode === "comment" || metaAnnotate) && pickChain.length > 0) {
      const delta = data.delta === -1 ? -1 : 1;
      const nextIdx = Math.max(0, Math.min(pickChain.length - 1, pickIndex + delta));
      if (nextIdx !== pickIndex && pickChain[nextIdx]?.isConnected) {
        pickIndex = nextIdx;
        picked = pickChain[pickIndex]!;
        pickedRegion = null;
        hovered = null;
        emitPick(picked);
        schedule(DIRTY_HOVER | DIRTY_PICK);
      }
    }
  } else if (data.type === "host-options") {
    if (typeof data.nativeScroll === "boolean") nativeScroll = data.nativeScroll;
    if (typeof data.metaAnnotate === "boolean") metaAnnotate = data.metaAnnotate;
    if (typeof data.showPinsInPreview === "boolean") showPinsInPreview = data.showPinsInPreview;
    if (typeof data.hideProtoNav === "boolean") {
      hideProtoNav = data.hideProtoNav;
      if (applyProtoNavVisibility()) {
        lastHeight = -1;
        reportSize();
      }
    }
    if (nativeScroll) {
      nativeScrollPrepared = false;
      prepareNativeScrollLayout();
      lastHeight = -1;
      reportSize();
    }
    showToolCursor();
    schedule(DIRTY_OVERLAY);
  } else if (data.type === "clear-hover") {
    if (!hovered) return;
    hovered = null;
    schedule(DIRTY_HOVER);
  } else if (data.type === "interact-hold") {
    hostInteractHeld = Boolean(data.on);
    if (hostInteractHeld) {
      if (mode !== "preview") cancelPick();
      hovered = null;
      if (isTempAnnotate()) {
        hintEl = null;
        hintDest = null;
      }
    } else {
      localInteractHeld = false;
      if (mode === "preview") {
        hovered = null;
      } else {
        hintEl = null;
        hintDest = null;
      }
    }
    showToolCursor();
    schedule(DIRTY_HOVER | DIRTY_PINS);
  } else if (data.type === "link-titles") {
    titles = Object.create(null);
    const list = Array.isArray(data.entries) ? data.entries.slice(0, 200) : [];
    for (const entry of list) {
      if (!entry || typeof entry !== "object" || typeof (entry as { title?: unknown }).title !== "string") continue;
      const e = entry as { file?: unknown; artboard?: unknown; title: string };
      if (typeof e.file === "string" && e.file) titles[`file:${e.file}`] = e.title.slice(0, 120);
      if (typeof e.artboard === "string" && e.artboard) titles[`board:${e.artboard}`] = e.title.slice(0, 120);
    }
    if (hintEl) schedule(DIRTY_HOVER);
  }
});

function flushHoverMove(): void {
  hoverMoveRaf = 0;
  const move = pendingHoverMove;
  pendingHoverMove = null;
  if (!move) return;
  if ((mode === "preview" && !isTempAnnotate()) || isInteractActive()) {
    if (editing) return;
    const jump = parseLinkTarget(move.target, isOurs);
    const nextHint = jump ? jump.el : null;
    if (nextHint !== hintEl || (jump && hintDest && jump.key !== hintDest.key)) {
      hintEl = nextHint;
      hintDest = jump;
      schedule(DIRTY_HOVER);
    }
    return;
  }
  if ((!isCommentActive() && mode !== "move") || editing || marquee?.active) return;
  const next = mode === "move" && !isCommentActive() ? movable(move.target) : target(move.target, move.altKey);
  if (next !== hovered) { hovered = next; schedule(DIRTY_HOVER); }
}

document.addEventListener("mousemove", (event) => {
  const modHeld = Boolean(event.metaKey || event.ctrlKey);
  if (modHeld) {
    if (!localInteractHeld) setLocalInteract(true);
  } else if (localInteractHeld || hostInteractHeld) {
    clearInteract(true);
  }
  pendingHoverMove = { target: event.target, altKey: event.altKey };
  if (!hoverMoveRaf) hoverMoveRaf = requestAnimationFrame(flushHoverMove);
}, true);

document.addEventListener("mouseout", (event) => {
  if (!event.relatedTarget && hovered) { hovered = null; schedule(DIRTY_HOVER); }
  if (!event.relatedTarget && hintEl) { hintEl = null; hintDest = null; schedule(DIRTY_HOVER); }
});

for (const type of ["mousedown", "mouseup", "pointerdown", "pointerup", "dblclick", "submit", "touchstart"] as const) {
  document.addEventListener(type, (event) => {
    if (isOurs(event.target)) return;
    if (mode === "preview") {
      if (!metaAnnotate) return;
      if (type === "pointerdown" || type === "mousedown") {
        if (isInteractEvent(event as MouseEvent) || isTempAnnotate()) {
          annotatePointer = true;
        } else {
          annotatePointer = false;
        }
      }
      const modAnnotate = isInteractEvent(event as MouseEvent) || isTempAnnotate() || annotatePointer || Boolean(marquee);
      if (!modAnnotate) return;
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    if (mode !== "comment" && mode !== "move") return;
    if (inEditor(event.target)) { event.stopPropagation(); return; }
    if (type === "pointerdown" || type === "mousedown") {
      if (isInteractEvent(event as MouseEvent)) {
        interactPointer = true;
        cancelPick();
        setLocalInteract(true);
        return;
      }
      if (localInteractHeld || hostInteractHeld) clearInteract(true);
      interactPointer = false;
    } else if (type === "pointerup" || type === "mouseup" || type === "dblclick") {
      if (isInteractEvent(event as MouseEvent) || interactPointer) return;
    } else if (type === "submit") {
      if (isInteractActive() || interactPointer || editable(document.activeElement)) return;
    }
    if (type === "dblclick" && !nativeScroll && (mode === "move" || mode === "comment")) {
      const node = textAt(event as MouseEvent);
      if (node) startEdit(node);
      else postRuntime({ type: "uneditable", reason: "no-text" });
    }
    event.preventDefault();
    event.stopPropagation();
  }, true);
}

document.addEventListener("contextmenu", (event) => {
  if (isOurs(event.target)) return;
  if (mode === "preview" && metaAnnotate && (isInteractEvent(event) || isTempAnnotate())) {
    event.preventDefault();
    event.stopPropagation();
  }
}, true);

window.addEventListener("pointerdown", (event) => {
  if (event.button !== 0 || isOurs(event.target)) return;
  if (inEditor(event.target)) return;
  if (mode === "preview") {
    if (!metaAnnotate || !(isInteractEvent(event) || isTempAnnotate())) return;
    annotatePointer = true;
    if (!localInteractHeld) setLocalInteract(true);
    suppressClick = false;
    try { window.focus(); } catch { /* ignore */ }
    event.preventDefault();
    event.stopPropagation();
    marquee = {
      startX: event.clientX,
      startY: event.clientY,
      curX: event.clientX,
      curY: event.clientY,
      pointerId: event.pointerId,
      captured: false,
      active: false,
      rawTarget: event.target,
    };
    return;
  }
  if (mode !== "move" && mode !== "comment") return;
  if (isInteractEvent(event)) {
    interactPointer = true;
    cancelPick();
    return;
  }
  interactPointer = false;
  if (mode === "comment") cancelPick();
  suppressClick = false;
  endEdit(true);
  if (mode === "comment") {
    try { window.focus(); } catch { /* ignore */ }
    event.preventDefault();
    event.stopPropagation();
    marquee = {
      startX: event.clientX,
      startY: event.clientY,
      curX: event.clientX,
      curY: event.clientY,
      pointerId: event.pointerId,
      captured: false,
      active: false,
      rawTarget: event.target,
    };
    return;
  }
  const el = movable(event.target);
  try { window.focus(); } catch { /* ignore */ }
  selected = el;
  hovered = null;
  schedule(DIRTY_HOVER);
  const page = event.target === document.documentElement || event.target === document.body;
  const base = el ? baseOf(el) : null;
  const keys = base && base.kind === "position" ? ["left", "top"] : ["translate"];
  drag = {
    el, base, x: event.clientX, y: event.clientY, moved: false,
    before: el && base ? inlineOf(el, keys) : null,
    refuse: !el ? (page ? "quiet" : "no-id") : !base ? "unit" : null,
  };
  if (el && base) try { el.setPointerCapture(event.pointerId); } catch { /* ignore */ }
}, true);

window.addEventListener("pointermove", (event) => {
  if (marquee) {
    const dx = event.clientX - marquee.startX;
    const dy = event.clientY - marquee.startY;
    marquee.curX = event.clientX;
    marquee.curY = event.clientY;
    if (!marquee.active && Math.hypot(dx, dy) >= 8) {
      marquee.active = true;
      if (!marquee.captured) {
        try {
          document.documentElement.setPointerCapture(marquee.pointerId);
          marquee.captured = true;
        } catch { /* ignore */ }
      }
      cancelPick();
      hovered = null;
      picked = null;
      pickedRegion = null;
      pickChain = [];
      pickIndex = 0;
      schedule(DIRTY_HOVER | DIRTY_PICK);
    }
    if (marquee.active) schedule(DIRTY_HOVER);
    return;
  }
  if (!drag) return;
  const dx = event.clientX - drag.x, dy = event.clientY - drag.y;
  if (!drag.moved && Math.abs(dx) + Math.abs(dy) < 3) return;
  if (drag.refuse) {
    if (drag.refuse !== "quiet") postRuntime({ type: "unmovable", reason: drag.refuse });
    drag = null;
    return;
  }
  if (!drag.el || !drag.base) return;
  drag.moved = true;
  applyStyle(drag.el, styleFor(drag.base, dx, dy));
  schedule(DIRTY_HOVER | DIRTY_PINS);
}, true);

function endDrag(event: PointerEvent): void {
  if (marquee) {
    const done = marquee;
    marquee = null;
    if (done.captured) {
      try { document.documentElement.releasePointerCapture(done.pointerId); } catch { /* ignore */ }
    }
    if (done.active) {
      suppressClick = true;
      const viewBox: RectBox = {
        x: Math.min(done.startX, event.clientX),
        y: Math.min(done.startY, event.clientY),
        width: Math.abs(event.clientX - done.startX),
        height: Math.abs(event.clientY - done.startY),
      };
      if (viewBox.width >= 10 && viewBox.height >= 10) {
        const pageBox: RectBox = {
          x: viewBox.x + window.scrollX,
          y: viewBox.y + window.scrollY,
          width: viewBox.width,
          height: viewBox.height,
        };
        picked = null;
        pickedRegion = pageBox;
        pickChain = [];
        pickIndex = 0;
        hovered = null;
        schedule(DIRTY_HOVER | DIRTY_PICK);
        postRuntime({
          type: "pick",
          picked: describeRegion(viewBox, pageBox, done.rawTarget),
          viewport: viewBox,
          canExpand: false,
          canShrink: false,
        });
      } else {
        schedule(DIRTY_HOVER);
      }
      return;
    }
  }
  if (!drag) return;
  const done = drag;
  drag = null;
  if (done.moved && done.el && done.base) {
    if (mode === "comment") suppressClick = true;
    reportMove(done.el, done.before, styleFor(done.base, event.clientX - done.x, event.clientY - done.y));
  }
  schedule(DIRTY_HOVER | DIRTY_PINS | DIRTY_SIZE);
}
window.addEventListener("pointerup", endDrag, true);
window.addEventListener("pointercancel", endDrag, true);

document.addEventListener("click", (event) => {
  if (isOurs(event.target)) return;
  if (inEditor(event.target)) { event.stopPropagation(); return; }
  const dragged = suppressClick;
  suppressClick = false;
  const passthrough = isInteractEvent(event) || interactPointer;
  if ((mode === "move" || mode === "comment") && passthrough) {
    // Keep interactPointer true through the synchronous default action (e.g. <label> -> <input> click or <form> submit).
    interactPointer = true;
    queueMicrotask(() => { interactPointer = false; });
    handleInteractClick(event, isOurs);
    return;
  }
  interactPointer = false;
  if (mode === "move") {
    event.preventDefault();
    event.stopPropagation();
    return;
  }
  const previewAnnotate = mode === "preview" && metaAnnotate && (isInteractEvent(event) || isTempAnnotate() || annotatePointer);
  annotatePointer = false;
  if (mode === "comment" || previewAnnotate) {
    event.preventDefault();
    event.stopPropagation();
    if (dragged || (mode === "comment" && !nativeScroll && event.detail > 1)) return;
    const el = target(event.target, event.altKey);
    if (!el) return;
    lastClickView = { x: event.clientX, y: event.clientY };
    picked = el;
    pickedRegion = null;
    selected = null;
    pickChain = buildSelectionChain(el, isOurs);
    pickIndex = 0;
    schedule(DIRTY_HOVER | DIRTY_PICK);
    cancelPick();
    // Temporary Cmd/Ctrl annotate or Presentation mode emits immediately (no double-click text edit delay).
    if (mode === "preview" || nativeScroll) {
      emitPick(el);
      return;
    }
    pickTimer = window.setTimeout(() => {
      pickTimer = 0;
      if (mode !== "comment" || !el.isConnected) return;
      emitPick(el);
    }, 220);
    return;
  }
}, true);

// Bubble-phase inter-artboard link navigation in preview/demo mode so element click handlers
// (e.g. writing `window.__dcState.set(...)` or aborting via `event.preventDefault()`) run first.
document.addEventListener("click", (event) => {
  if (event.defaultPrevented || mode !== "preview" || isOurs(event.target) || inEditor(event.target)) return;
  const jump = parseLinkTarget(event.target, isOurs);
  if (!jump) return;
  event.preventDefault();
  postRuntime(jump.message);
}, false);

let panning = false;
function endPan(event: PointerEvent): void {
  panning = false;
  postRuntime({ type: "pan", phase: "end", x: event.clientX, y: event.clientY });
}
window.addEventListener("pointerdown", (event) => {
  if (event.button !== 1) return;
  event.preventDefault();
  event.stopPropagation();
  panning = true;
  postRuntime({ type: "pan", phase: "start", x: event.clientX, y: event.clientY });
}, true);
window.addEventListener("pointermove", (event) => {
  if (panning && !(event.buttons & 4)) endPan(event);
}, true);
window.addEventListener("pointerup", (event) => {
  if (panning && event.button === 1) endPan(event);
}, true);
for (const type of ["mousedown", "auxclick"] as const) {
  window.addEventListener(type, (event) => {
    if (event.button !== 1) return;
    event.preventDefault();
    event.stopPropagation();
  }, true);
}

window.addEventListener("wheel", (event) => {
  if (nativeScroll) return;
  const zoom = event.ctrlKey || event.metaKey;
  if (!zoom && canScroll(event.target, event.deltaX, event.deltaY)) return;
  event.preventDefault();
  postRuntime({ type: "wheel", deltaX: event.deltaX, deltaY: event.deltaY, zoom, x: event.clientX, y: event.clientY });
}, { passive: false });

window.addEventListener("keydown", (event) => {
  const meta = event.metaKey || event.ctrlKey;
  const key = event.key;
  if ((key === "Meta" || key === "Control") && !editing) {
    setLocalInteract(true);
  }
  if (editing) {
    event.stopPropagation();
    if (key === "Enter" || key === "Escape") {
      event.preventDefault();
      endEdit(key === "Enter");
    }
    return;
  }
  if (editable(event.target)) return;
  if ((mode === "move" || mode === "comment") && selected && key === "Enter" && !meta && !event.shiftKey) {
    const first = firstText(selected);
    if (first) { event.preventDefault(); startEdit(first); return; }
  }
  const arrows: Record<string, [number, number]> = {
    ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1],
  };
  const delta = arrows[key];
  if ((mode === "move" || mode === "comment") && selected && delta && !meta) {
    event.preventDefault();
    const base = baseOf(selected);
    if (!base) return;
    const step = event.shiftKey ? 10 : 1;
    const keys = base.kind === "position" ? ["left", "top"] : ["translate"];
    const before = inlineOf(selected, keys);
    const after = styleFor(base, delta[0] * step, delta[1] * step);
    applyStyle(selected, after);
    reportMove(selected, before, after);
    schedule(DIRTY_HOVER | DIRTY_PINS | DIRTY_SIZE);
    return;
  }
  if (key === "Escape" && selected) { cancelPick(); selected = null; schedule(DIRTY_HOVER); }
  const wanted = key === "Escape" || (nativeScroll && !meta && !event.altKey && (key === "ArrowLeft" || key === "ArrowRight")) ||
    (event.shiftKey && (key === "G" || key === "g" || key === "?")) ||
    (meta && (key === "=" || key === "+" || key === "-" || key === "0" || key === "z" || key === "Z" || key === "k" || key === "K")) ||
    (!meta && !event.shiftKey && (key === "c" || key === "v" || key === "h" || key === "p" || key === "P"));
  if (!wanted) return;
  if (meta) event.preventDefault();
  postRuntime({ type: "key", key, meta, shift: event.shiftKey });
}, true);

window.addEventListener("keyup", (event) => {
  if ((event.key === "Meta" || event.key === "Control") && !event.metaKey && !event.ctrlKey) {
    clearInteract(true);
  }
}, true);

window.addEventListener("blur", () => {
  interactPointer = false;
  annotatePointer = false;
  clearInteract(true);
});

window.addEventListener("scroll", () => schedule(DIRTY_HOVER | DIRTY_PICK | DIRTY_PINS), true);
window.addEventListener("resize", () => schedule(DIRTY_SIZE | DIRTY_PINS | DIRTY_PICK));

function start(): void {
  ensureLayer();
  showToolCursor();
  handshake.sendHello();
  if (window.ResizeObserver) {
    const observer = new ResizeObserver(() => schedule(DIRTY_SIZE | DIRTY_PINS | DIRTY_PICK));
    observer.observe(document.documentElement);
    if (document.body) observer.observe(document.body);
  }
  if (window.MutationObserver && document.body) {
    let mutTimer = 0;
    const triggerMutation = () => {
      if (mutTimer) return;
      mutTimer = window.setTimeout(() => {
        mutTimer = 0;
        schedule(DIRTY_SIZE | DIRTY_PINS | DIRTY_PICK);
      }, 200);
    };
    new MutationObserver((records) => {
      const ours = touched;
      touched = [];
      let relevant = false;
      for (let i = 0; i < records.length; i += 1) {
        const r = records[i]!;
        if (isOurs(r.target)) continue;
        if (r.type === "attributes" && r.attributeName === "style" && ours.includes(r.target)) continue;
        relevant = true;
        break;
      }
      if (!relevant) return;
      triggerMutation();
    }).observe(document.body, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ["class", "hidden", "open", "style"],
    });
  }
  window.addEventListener("load", () => {
    if (hideProtoNav && applyProtoNavVisibility()) {
      lastHeight = -1;
      reportSize();
    }
    schedule(DIRTY_SIZE | DIRTY_PINS | DIRTY_PICK);
  });
  try { document.fonts?.ready?.then(() => schedule(DIRTY_SIZE | DIRTY_PINS | DIRTY_PICK), () => {}); } catch { /* ignore */ }
  lastHeight = pageHeight();
  postRuntime({ type: "ready", height: lastHeight });
  schedule(DIRTY_ALL);
}

if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start);
else start();
