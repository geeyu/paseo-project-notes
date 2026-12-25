import { PROTOCOL_MARK } from "../../../shared/canvas/runtime-constants";
import { COMMENT_CURSOR } from "../cursors";
import {
  buildSelectionChain,
  clipText,
  createHandshake,
  createMotionStateController,
  cssPath,
  extractElementText,
  extractRegionText,
  handleInteractClick,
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

interface ScanCache {
  at: number;
  direct: Record<string, Array<{ target: string | Element; prop: string }>>;
  derived: Record<string, string[]>;
  uses: Record<string, { elements: Element[]; props: string[][] }>;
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
let layersOn = false;
let layersAt = 0;
let lastLayers = "";
let lastSelection = "";
let layerHover: Element | null = null;
let frameQueued = false;
let lastHeight = -1;
let tweakNames: string[] = [];
let tweakShown: string | null = null;
let tweakLayer: HTMLElement | null = null;
let veil: HTMLCanvasElement | null = null;
let scanCache: ScanCache | null = null;
let lastTweakHover = "";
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
  schedule();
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
  schedule();
  if (notifyHost) postRuntime({ type: "interact-hold", on: false });
}
let touched: Node[] = [];

const COLORS: Record<string, string> = { pending: "#d97757", sent: "#3b82f6", resolved: "#16a34a" };
const PX = /^-?\d+(?:\.\d+)?px$/;
const VAR_REF = /var\(\s*(--[A-Za-z0-9_-]+)/g;
const PSEUDO_ELEMENT = /::?(?:before|after|first-line|first-letter|marker|placeholder|selection|backdrop|file-selector-button)\b/g;
const DYNAMIC = /:(?:hover|focus|focus-visible|focus-within|active|visited|target)\b/g;
const PROPERTY_STYLES = [
  "display", "color", "background-color", "font-family", "font-size", "font-weight",
  "line-height", "padding", "margin", "border-radius", "opacity",
];

let nativeScrollPrepared = false;

const SHELL_CLASS_RE = /\b(?:page|shell|app|wrapper|container|canvas|frame|layout|root|stage|deck|slide)\b/i;
const EXPLICIT_RIBBON_CLASS_RE = /\b(?:proto-ribbon|canvas-nav|artboard-nav|deck-nav|prototype-nav|page-tabs|slide-nav|doc-nav)\b/i;
// i18n-ignore
const EXPLICIT_RIBBON_ARIA_RE = /画布导航|原型导航|页面切换|页签导航|artboard\s*nav|page\s*switcher/i;
const EXPLICIT_RIBBON_ID_RE = /^(?:ribbon|proto-ribbon|canvas-nav|top-nav)$/i;
// i18n-ignore
const REPLAY_MOTION_TEXT_RE = /^(?:重播动效|重播动画|重新播放|replay\s*(?:motion|animation)?)$/i;

function isSubstantiveChild(el: Element): boolean {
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

function isProtoRibbonElement(el: Element): boolean {
  if (!isSubstantiveChild(el)) return false;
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

  // Always include every <button> (including business controls inside <header>) so product headers
  // with action buttons are never misclassified as multi-page prototype ribbons.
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

function hideProtoNode(el: Element): boolean {
  if (isOurs(el) || el.hasAttribute("data-dc-keep") || el.hasAttribute("data-dc-proto-hidden")) return false;
  const htmlEl = el as HTMLElement;
  const prev = htmlEl.style.getPropertyValue("display");
  const prevPrio = htmlEl.style.getPropertyPriority("display");
  htmlEl.setAttribute("data-dc-proto-hidden", "1");
  htmlEl.setAttribute("data-dc-proto-prev-display", prevPrio ? `${prev}|${prevPrio}` : prev);
  htmlEl.style.setProperty("display", "none", "important");
  touched.push(el);
  return true;
}

function restoreProtoHiddenNodes(): boolean {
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
    touched.push(htmlEl);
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

function cleanTopHeaderRedundantControls(header: Element): boolean {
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
    // 1. Empty pure-color-block button with no text, no aria-label, no title, and no icon.
    if (!text && !aria && !title && !hasVisualChild && !btn.hasAttribute("data-dc-link")) {
      if (hideProtoNode(btn)) changed = true;
      continue;
    }
    // 2. Isolated "Replay motion" utility button in top header/nav.
    if (text && REPLAY_MOTION_TEXT_RE.test(text) && !btn.hasAttribute("data-dc-link")) {
      if (hideProtoNode(btn)) changed = true;
    }
  }
  return changed;
}

function applyProtoNavVisibility(): boolean {
  if (!document.body) return false;
  if (!hideProtoNav) {
    return restoreProtoHiddenNodes();
  }
  let changed = false;
  const visited = new Set<Element>();

  const scanContainer = (container: Element, depth: number): void => {
    const children = Array.from(container.children).filter(isSubstantiveChild);
    const limit = Math.min(children.length, 3);
    for (let i = 0; i < limit; i += 1) {
      const el = children[i]!;
      if (visited.has(el)) continue;
      visited.add(el);
      if (isProtoRibbonElement(el)) {
        if (hideProtoNode(el)) changed = true;
        continue;
      }
      if (el.tagName === "HEADER" || el.tagName === "NAV") {
        // Check nested switcher bars inside a header before checking stray controls.
        const nestedNavs = el.querySelectorAll('nav, [role="tablist"]');
        for (let j = 0; j < nestedNavs.length; j += 1) {
          const sub = nestedNavs[j]!;
          if (isProtoRibbonElement(sub) && hideProtoNode(sub)) changed = true;
        }
        if (cleanTopHeaderRedundantControls(el)) changed = true;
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

/**
 * In presentation (`nativeScroll`) mode, neutralizes `100vh` rules so sibling headers never trigger
 * an infinite auto-height feedback loop, and applies proto-nav cleanup when `hideProtoNav` is enabled.
 */
function prepareNativeScrollLayout(): void {
  const b = document.body;
  if (!b) return;
  if (hideProtoNav) {
    applyProtoNavVisibility();
  }
  if (!document.getElementById("__dc_native_vh_fix")) {
    const st = document.createElement("style");
    st.id = "__dc_native_vh_fix";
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
  schedule();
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
  schedule();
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

// ---- Tweak scanning & highlight ----

function declarations(text: string): Array<{ prop: string; value: string }> {
  const out: Array<{ prop: string; value: string }> = [];
  let depth = 0, quote = "", cur = "";
  const push = () => {
    const i = cur.indexOf(":");
    if (i > 0) out.push({ prop: cur.slice(0, i).trim().toLowerCase(), value: cur.slice(i + 1) });
    cur = "";
  };
  for (let k = 0; k < text.length; k++) {
    const ch = text[k]!;
    if (quote) { if (ch === quote) quote = ""; }
    else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "(") depth++;
    else if (ch === ")") depth = Math.max(0, depth - 1);
    else if (ch === ";" && depth === 0) { push(); continue; }
    cur += ch;
  }
  push();
  return out;
}

function scan(): ScanCache {
  if (scanCache && Date.now() - scanCache.at < 800) return scanCache;
  const direct: ScanCache["direct"] = {};
  const derived: ScanCache["derived"] = {};
  const note = (targetRef: string | Element, text: string | null) => {
    for (const d of declarations(text || "")) {
      VAR_REF.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = VAR_REF.exec(d.value))) {
        const ref = m[1]!;
        if (d.prop.startsWith("--")) (derived[d.prop] ??= []).push(ref);
        else (direct[ref] ??= []).push({ target: targetRef, prop: d.prop });
      }
    }
  };
  const walk = (rules: CSSRuleList) => {
    for (let i = 0; i < rules.length; i++) {
      const rule = rules[i] as CSSStyleRule & { cssRules?: CSSRuleList };
      if (rule.selectorText !== undefined && rule.style) note(rule.selectorText, rule.style.cssText);
      if (rule.cssRules) walk(rule.cssRules);
    }
  };
  for (let i = 0; i < document.styleSheets.length; i++) {
    try { walk(document.styleSheets[i]!.cssRules); } catch { /* cross-origin sheet */ }
  }
  const styled = document.querySelectorAll("[style]");
  for (let j = 0; j < styled.length; j++) {
    const el = styled[j]!;
    if (!isOurs(el)) note(el, el.getAttribute("style"));
  }
  scanCache = { at: Date.now(), direct, derived, uses: {} };
  return scanCache;
}

function elementsFor(targetRef: string | Element): Element[] {
  if (typeof targetRef !== "string") return [targetRef];
  const parts = targetRef
    .split(",")
    .map((part) => part.replace(PSEUDO_ELEMENT, "").replace(DYNAMIC, "").trim())
    .filter((part) => part && !/[>+~]$/.test(part));
  if (!parts.length) return [];
  try { return Array.from(document.querySelectorAll(parts.join(","))); } catch { return []; }
}

function usesOf(name: string): { elements: Element[]; props: string[][] } {
  const s = scan();
  if (s.uses[name]) return s.uses[name]!;
  const names = [name];
  const seen: Record<string, boolean> = { [name]: true };
  for (let i = 0; i < names.length; i++) {
    const cur = names[i]!;
    for (const prop of Object.keys(s.derived)) {
      if (!seen[prop] && s.derived[prop]!.includes(cur)) {
        seen[prop] = true;
        names.push(prop);
      }
    }
  }
  const found: Element[] = [], props: string[][] = [];
  for (const n of names) {
    for (const use of s.direct[n] || []) {
      for (const el of elementsFor(use.target)) {
        if (isOurs(el) || !(el === document.documentElement || (document.body && document.body.contains(el)))) continue;
        const at = found.indexOf(el);
        if (at < 0) { found.push(el); props.push([use.prop]); }
        else if (!props[at]!.includes(use.prop)) props[at]!.push(use.prop);
      }
    }
  }
  s.uses[name] = { elements: found, props };
  return s.uses[name]!;
}

function reportTweakUses(): void {
  if (!tweakNames.length) return;
  scanCache = null;
  const counts: Record<string, number> = {};
  for (const name of tweakNames) counts[name] = usesOf(name).elements.length;
  postRuntime({ type: "tweak-uses", counts });
}

function tweaksAt(el: Element): string[] {
  const out: string[] = [];
  for (const name of tweakNames) {
    const found = usesOf(name).elements;
    for (let x: Element | null = el; x && x !== document.body && x !== document.documentElement; x = x.parentElement) {
      if (found.includes(x)) { out.push(name); break; }
    }
  }
  return out;
}

function hoverTweaks(el: EventTarget | null): void {
  const names = el instanceof Element && tweakNames.length ? tweaksAt(el) : [];
  const key = names.join(" ");
  if (key === lastTweakHover) return;
  lastTweakHover = key;
  postRuntime({ type: "tweak-hover", names });
}

function measure(el: Element): { r: DOMRect; radius: number; hidden: boolean } {
  const cs = getComputedStyle(el);
  const hidden = cs.display === "none";
  const htmlEl = el as HTMLElement;
  let saved: { attr: string | null; display: [string, string]; visibility: [string, string] } | null = null;
  if (hidden) {
    saved = {
      attr: el.getAttribute("style"),
      display: [htmlEl.style.getPropertyValue("display"), htmlEl.style.getPropertyPriority("display")],
      visibility: [htmlEl.style.getPropertyValue("visibility"), htmlEl.style.getPropertyPriority("visibility")],
    };
    touched.push(el);
    htmlEl.style.setProperty("display", "block", "important");
    htmlEl.style.setProperty("visibility", "hidden", "important");
  }
  const r = el.getBoundingClientRect();
  const radius = cs.borderTopLeftRadius || "0";
  const px = /%$/.test(radius) ? (parseFloat(radius) / 100) * r.width : parseFloat(radius) || 0;
  if (saved) {
    if (saved.attr === null) el.removeAttribute("style");
    else {
      if (saved.display[0]) htmlEl.style.setProperty("display", saved.display[0], saved.display[1]);
      else htmlEl.style.removeProperty("display");
      if (saved.visibility[0]) htmlEl.style.setProperty("visibility", saved.visibility[0], saved.visibility[1]);
      else htmlEl.style.removeProperty("visibility");
    }
  }
  return { r, radius: px, hidden };
}

function opaque(color: string | null | undefined): boolean {
  return Boolean(color && color !== "transparent" && !/rgba\([^)]*,\s*0\)$/.test(color));
}

function pageBackground(): string {
  for (const el of [document.body, document.documentElement]) {
    const c = el && getComputedStyle(el).backgroundColor;
    if (opaque(c)) return c!;
  }
  const ink = document.body ? getComputedStyle(document.body).color : "";
  const rgb = (ink.match(/\d+(\.\d+)?/g) || []).slice(0, 3).map(Number);
  const light = rgb.length === 3 && 0.2126 * rgb[0]! + 0.7152 * rgb[1]! + 0.0722 * rgb[2]! > 150;
  return light ? "#121212" : "#ffffff";
}

function drawTweak(): void {
  if (!tweakLayer || !veil) return;
  while (tweakLayer.firstChild) tweakLayer.removeChild(tweakLayer.firstChild);
  const ctx = veil.getContext("2d");
  if (!tweakShown || !ctx) { veil.style.display = "none"; return; }
  const use = usesOf(tweakShown);
  const w = document.documentElement.clientWidth || window.innerWidth, h = window.innerHeight;
  if (veil.width !== w || veil.height !== h) { veil.width = w; veil.height = h; }
  veil.style.display = "block";
  ctx.clearRect(0, 0, w, h);
  ctx.globalCompositeOperation = "source-over";
  ctx.globalAlpha = 0.74;
  ctx.fillStyle = pageBackground();
  ctx.fillRect(0, 0, w, h);
  ctx.globalAlpha = 1;
  ctx.globalCompositeOperation = "destination-out";
  const pad = 3 * scale;
  let tagged = false;
  use.elements.forEach((el, i) => {
    const m = measure(el);
    if (m.r.width === 0 && m.r.height === 0) return;
    if (!m.hidden) {
      ctx.beginPath();
      if (ctx.roundRect) ctx.roundRect(m.r.left - pad, m.r.top - pad, m.r.width + pad * 2, m.r.height + pad * 2, m.radius + pad);
      else ctx.rect(m.r.left - pad, m.r.top - pad, m.r.width + pad * 2, m.r.height + pad * 2);
      ctx.fill();
    }
    const box = document.createElement("div");
    box.className = `tw${m.hidden ? " hidden" : ""}`;
    box.style.left = `${m.r.left + window.scrollX - pad}px`;
    box.style.top = `${m.r.top + window.scrollY - pad}px`;
    box.style.width = `${m.r.width + pad * 2}px`;
    box.style.height = `${m.r.height + pad * 2}px`;
    box.style.borderRadius = `${m.radius + pad}px`;
    box.style.borderWidth = `${1.5 * scale}px`;
    if (!tagged) {
      tagged = true;
      const tag = document.createElement("span");
      tag.className = "tag";
      const props = use.props[i]!;
      tag.textContent = (props.length > 2 ? `${props.slice(0, 2).join(" · ")} +${props.length - 2}` : props.join(" · ")) + (m.hidden ? " (hidden)" : "");
      tag.style.transform = `scale(${scale})`;
      box.appendChild(tag);
    }
    tweakLayer!.appendChild(box);
  });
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
    ".veil{position:fixed;left:0;top:0;pointer-events:none;display:none}",
    ".tw{position:absolute;box-sizing:border-box;border:1.5px solid #0d99ff;background:rgba(13,153,255,.06);pointer-events:none}",
    ".tw.hidden{border-style:dashed;background:transparent}",
    ".tw .tag{position:absolute;left:0;bottom:100%;margin-bottom:2px;padding:0 5px;height:17px;border-radius:4px 4px 4px 0;background:#0d99ff;",
    "color:#fff;font:600 10.5px/17px ui-monospace,SFMono-Regular,Menlo,monospace;white-space:nowrap;transform-origin:0 100%}",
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
  veil = document.createElement("canvas");
  veil.className = "veil";
  tweakLayer = document.createElement("div");
  root.appendChild(veil);
  root.appendChild(tweakLayer);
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

function render(): void {
  frameQueued = false;
  ensureLayer();
  if (!layer || !grid || !hoverBox || !pinHoverBox || !pickBox || !marqueeBox || !selBox || !hintBox || !hintTag || !veil) return;
  place(pinHoverBox, null, 1.5);
  const preview = mode === "preview";
  const interact = isInteractActive();
  const tempAnnotate = isTempAnnotate();
  const commenting = isCommentActive();
  grid.style.display = guides && !preview ? "block" : "none";
  const hovering = (commenting || (mode === "move" && !interact)) && hovered && hovered.isConnected && hovered !== selected && !drag && !marquee?.active && !editing;
  const pointed = layerHover && layerHover.isConnected && layerHover !== selected ? layerHover : null;
  hoverBox.className = `box hover${(mode === "move" && !commenting) || pointed ? " move" : ""}`;
  place(hoverBox, pointed ? pageRect(pointed) : hovering ? pageRect(hovered!) : null, 1.5);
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
  for (let c = 0; c < selBox.children.length; c++) {
    (selBox.children[c] as HTMLElement).style.transform = `scale(${scale})`;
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
  if (preview) veil.style.display = "none";
  else drawTweak();
  while (layer.firstChild) layer.removeChild(layer.firstChild);
  const maxX = document.documentElement.clientWidth || window.innerWidth;
  if (!preview || showPinsInPreview || tempAnnotate) {
    for (const pin of pins) {
      const el = findPinElement(pin);
      const rect = el ? pageRect(el) : pin.rect;
      const dot = document.createElement("div");
      dot.className = `pin${pin.id === selectedId ? " selected" : ""}${pin.status === "resolved" ? " resolved" : ""}`;
      dot.style.background = COLORS[pin.status] || COLORS.pending!;
      dot.style.transform = `scale(${scale * (pin.id === selectedId ? 1.25 : 1)})`;
      const inset = 14 * scale;
      dot.style.left = `${Math.min(Math.max(rect.x + rect.width, inset), maxX - inset)}px`;
      dot.style.top = `${Math.max(rect.y, inset)}px`;
      dot.textContent = String(pin.number);
      dot.title = `#${pin.number}`;
      dot.addEventListener("pointerenter", () => {
        if (!pinHoverBox) return;
        const liveEl = findPinElement(pin);
        const liveRect = liveEl ? pageRect(liveEl) : pin.rect;
        pinHoverBox.style.borderStyle = pin.path?.startsWith("region@") ? "dashed" : "solid";
        place(pinHoverBox, liveRect, 1.5);
      });
      dot.addEventListener("pointerleave", () => {
        place(pinHoverBox, null, 1.5);
      });
      dot.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        place(pinHoverBox, null, 1.5);
        postRuntime({ type: "pin", id: pin.id, viewport: viewRect(dot) });
      });
      layer.appendChild(dot);
    }
  }
  reportSize();
  reportLayers();
  reportSelection();
}

function named(id: unknown): Element | null {
  if (typeof id !== "string" || !id) return null;
  const el = document.querySelector(`[data-dc-id="${CSS.escape(id)}"]`);
  return el && el !== document.documentElement && el !== document.body ? el : null;
}

function layerNodes(): Array<{ id: string; tag: string; parent: number }> {
  const all = document.querySelectorAll("[data-dc-id]");
  const nodes: Array<{ id: string; tag: string; parent: number }> = [];
  const index = new Map<Element, number>();
  for (let i = 0; i < all.length && nodes.length < 2000; i++) {
    const el = all[i]!;
    if (el === document.documentElement || el === document.body || isOurs(el)) continue;
    let parent = -1;
    for (let up = el.parentElement; up; up = up.parentElement) {
      const idx = index.get(up);
      if (idx !== undefined) { parent = idx; break; }
    }
    index.set(el, nodes.length);
    nodes.push({ id: (el.getAttribute("data-dc-id") || "").slice(0, 120), tag: el.tagName.toLowerCase().slice(0, 40), parent });
  }
  return nodes;
}

function reportLayers(): void {
  if (!layersOn || Date.now() - layersAt < 400) return;
  layersAt = Date.now();
  const nodes = layerNodes();
  const key = JSON.stringify(nodes);
  if (key === lastLayers) return;
  lastLayers = key;
  postRuntime({ type: "layers", nodes });
}

function reportSelection(): void {
  if (!layersOn) return;
  const el = (mode === "move" || mode === "comment") && !editing && selected && selected.isConnected ? selected : null;
  let node: Record<string, unknown> | null = null;
  if (el) {
    const cs = getComputedStyle(el);
    const styles: Record<string, string> = {};
    for (const name of PROPERTY_STYLES) styles[name] = String(cs.getPropertyValue(name) || "").slice(0, 200);
    node = {
      id: (el.getAttribute("data-dc-id") || "").slice(0, 120),
      tag: el.tagName.toLowerCase().slice(0, 40),
      text: clipText((el as HTMLElement).innerText || el.textContent, 120),
      rect: pageRect(el),
      styles,
    };
  }
  const key = JSON.stringify(node);
  if (key === lastSelection) return;
  lastSelection = key;
  postRuntime({ type: "selection", node });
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

function schedule(): void {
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
  } else if (data.type === "motion") {
    motionState.applyMotion(data);
  } else if (data.type === "dc-state-sync") {
    motionState.syncState(data.state);
  } else if (data.type === "mode") {
    cancelPick();
    mode = typeof data.mode === "string" && ["move", "hand", "comment", "preview"].includes(data.mode) ? data.mode : "preview";
    hovered = null;
    hintEl = null;
    hintDest = null;
    if (mode !== "move" && mode !== "comment") { selected = null; drag = null; marquee = null; picked = null; pickedRegion = null; pickChain = []; pickIndex = 0; endEdit(true); }
    else if (mode !== "move") { drag = null; marquee = null; }
    showToolCursor();
  } else if (data.type === "set-style") {
    const styled = typeof data.dcId === "string" ? document.querySelector(`[data-dc-id="${CSS.escape(data.dcId)}"]`) : null;
    if (styled && data.style && typeof data.style === "object") applyStyle(styled, data.style as Record<string, string>);
  } else if (data.type === "set-text") {
    const textNode = data.target ? findText(data.target as TextTargetData) : null;
    if (textNode && typeof data.text === "string") textNode.data = data.text;
  } else if (data.type === "tweaks") {
    applyTweaks(data.vars as Record<string, unknown>);
  } else if (data.type === "tweak-scan") {
    tweakNames = Array.isArray(data.names) ? data.names.filter((n): n is string => typeof n === "string" && /^--[A-Za-z0-9_-]{1,60}$/.test(n)) : [];
    if (!tweakNames.length) { tweakShown = null; hoverTweaks(null); }
    reportTweakUses();
  } else if (data.type === "tweak-show") {
    tweakShown = typeof data.name === "string" && /^--[A-Za-z0-9_-]{1,60}$/.test(data.name) ? data.name : null;
  } else if (data.type === "pins") {
    pins = Array.isArray(data.pins) ? (data.pins as PinData[]) : [];
    selectedId = typeof data.selectedId === "string" ? data.selectedId : null;
  } else if (data.type === "guides") {
    guides = Boolean(data.on);
  } else if (data.type === "zoom") {
    scale = typeof data.zoom === "number" && data.zoom > 0 ? 1 / data.zoom : 1;
  } else if (data.type === "clear-selection") {
    cancelPick();
    picked = null;
    pickedRegion = null;
    pickChain = [];
    pickIndex = 0;
    marquee = null;
    selected = null;
    endEdit(true);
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
  } else if (data.type === "layers") {
    layersOn = Boolean(data.on);
    layersAt = 0;
    lastLayers = "";
    lastSelection = "";
    if (!layersOn) layerHover = null;
  } else if (data.type === "select") {
    endEdit(true);
    selected = mode === "move" || mode === "comment" ? named(data.id) : null;
    hovered = null;
  } else if (data.type === "point") {
    layerHover = named(data.id);
  } else if (data.type === "clear-hover") {
    hoverTweaks(null);
    if (!hovered) return;
    hovered = null;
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
  } else if (data.type === "link-titles") {
    titles = Object.create(null);
    const list = Array.isArray(data.entries) ? data.entries.slice(0, 200) : [];
    for (const entry of list) {
      if (!entry || typeof entry !== "object" || typeof (entry as { title?: unknown }).title !== "string") continue;
      const e = entry as { file?: unknown; artboard?: unknown; title: string };
      if (typeof e.file === "string" && e.file) titles[`file:${e.file}`] = e.title.slice(0, 120);
      if (typeof e.artboard === "string" && e.artboard) titles[`board:${e.artboard}`] = e.title.slice(0, 120);
    }
  }
  schedule();
});

document.addEventListener("mousemove", (event) => {
  if (tweakNames.length && mode !== "hand" && !isOurs(event.target)) hoverTweaks(event.target);
  const modHeld = Boolean(event.metaKey || event.ctrlKey);
  if (modHeld) {
    if (!localInteractHeld) setLocalInteract(true);
  } else if (localInteractHeld || hostInteractHeld) {
    clearInteract(true);
  }
  if ((mode === "preview" && !isTempAnnotate()) || isInteractActive()) {
    if (editing) return;
    const jump = parseLinkTarget(event.target, isOurs);
    const nextHint = jump ? jump.el : null;
    if (nextHint !== hintEl || (jump && hintDest && jump.key !== hintDest.key)) {
      hintEl = nextHint;
      hintDest = jump;
      schedule();
    }
    return;
  }
  if ((!isCommentActive() && mode !== "move") || editing || marquee?.active) return;
  const next = mode === "move" && !isCommentActive() ? movable(event.target) : target(event.target, event.altKey);
  if (next !== hovered) { hovered = next; schedule(); }
}, true);

document.addEventListener("mouseout", (event) => {
  if (!event.relatedTarget) hoverTweaks(null);
  if (!event.relatedTarget && hovered) { hovered = null; schedule(); }
  if (!event.relatedTarget && hintEl) { hintEl = null; hintDest = null; schedule(); }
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
  schedule();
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
    }
    if (marquee.active) schedule();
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
  schedule();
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
        schedule();
        postRuntime({
          type: "pick",
          picked: describeRegion(viewBox, pageBox, done.rawTarget),
          viewport: viewBox,
          canExpand: false,
          canShrink: false,
        });
      } else {
        schedule();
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
  schedule();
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
    schedule();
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
    schedule();
    return;
  }
  if (key === "Escape" && selected) { cancelPick(); selected = null; schedule(); }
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

window.addEventListener("scroll", schedule, true);
window.addEventListener("resize", schedule);

function start(): void {
  ensureLayer();
  showToolCursor();
  handshake.sendHello();
  if (window.ResizeObserver) {
    const observer = new ResizeObserver(schedule);
    observer.observe(document.documentElement);
    if (document.body) observer.observe(document.body);
  }
  if (window.MutationObserver && document.body) {
    let mutTimer = 0;
    const triggerMutation = () => {
      if (mutTimer) return;
      mutTimer = window.setTimeout(() => {
        mutTimer = 0;
        schedule();
      }, 120);
    };
    new MutationObserver((records) => {
      const ours = touched;
      touched = [];
      if (records.every((r) => r.type === "attributes" && r.attributeName === "style" && ours.includes(r.target))) return;
      scanCache = null;
      triggerMutation();
    }).observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true });
  }
  window.addEventListener("load", () => {
    if (hideProtoNav && applyProtoNavVisibility()) {
      lastHeight = -1;
      reportSize();
    }
    reportTweakUses();
    schedule();
  });
  try { document.fonts?.ready?.then(() => schedule(), () => {}); } catch { /* ignore */ }
  lastHeight = pageHeight();
  postRuntime({ type: "ready", height: lastHeight });
  schedule();
}

if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start);
else start();
