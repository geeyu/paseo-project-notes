/**
 * Deterministic checks for a design's pages: the floor a prototype must clear before it is handed
 * over. Each rule maps to something the canvas sandbox or the review quality bar makes mandatory,
 * so every finding is actionable by editing the page. Nothing here judges taste.
 *
 * Backed by `parse5` (WHATWG HTML5 AST) and `css-tree` (W3C CSS AST), so comments and inert text
 * never produce false positives.
 */
import { parse, type DefaultTreeAdapterTypes } from "parse5";
import type { DesignArchetype } from "../../shared/canvas/design";
import { auditRuleContrast, auditSemanticTokens, type CssVarEntry } from "./color-gate";
import { generateCss, parseCss, walkCss, type CssNode } from "./css-ast";
import { auditSvgElements } from "./svg-gate";

export type FindingCategory = "html" | "css" | "color" | "svg" | "a11y";
export type FindingLevel = "error" | "warn";

export interface Finding {
  file: string;
  line: number;
  rule: string;
  level: FindingLevel;
  category: FindingCategory;
  message: string;
  hint?: string;
}

export interface CheckOptions {
  /** Design archetype: enables UI token discipline rules for `ui` and duplicate-shell checks for `diagram`/`spec`. */
  archetype?: DesignArchetype;
  /** Total HTML artboard count in the design (elevates multi-page `duplicate-page-shell` nav tabs to error). */
  artboardCount?: number;
  /** Relative HTML filenames of artboards in the design (helps detect embedded cross-artboard tab shells). */
  artboardTargets?: readonly string[];
  /** Optional category allowlist to filter executed rules before running. */
  categories?: readonly FindingCategory[];
  /** Optional single artboard relative file path to filter target sources before running. */
  artboardFile?: string;
  /** Optional custom rule registry override (defaults to `CHECK_RULES`). */
  rules?: readonly CheckRule[];
}

/** Summarizes finding counts across all 5 quality gate categories. */
export function summarizeFindingsByCategory(findings: readonly Finding[]): Record<FindingCategory, number> {
  const counts: Record<FindingCategory, number> = {
    html: 0,
    css: 0,
    color: 0,
    svg: 0,
    a11y: 0,
  };
  for (const finding of findings) {
    counts[finding.category] += 1;
  }
  return counts;
}

/** A page's HTML or an external stylesheet it links. */
export type CheckSource =
  | { file: string; html: string; css?: undefined; reflow?: boolean; parsedDoc?: DefaultTreeAdapterTypes.Document }
  | { file: string; css: string; html?: undefined; reflow?: boolean };

type HtmlNode = DefaultTreeAdapterTypes.Node;
type HtmlElement = DefaultTreeAdapterTypes.Element;
type HtmlTextNode = DefaultTreeAdapterTypes.TextNode;
type HtmlTemplate = DefaultTreeAdapterTypes.Template;
type HtmlParentNode = DefaultTreeAdapterTypes.ParentNode;

function isElement(node: HtmlNode): node is HtmlElement {
  return "tagName" in node;
}

function isTextNode(node: HtmlNode): node is HtmlTextNode {
  return node.nodeName === "#text";
}

function isTemplate(node: HtmlNode): node is HtmlTemplate {
  return isElement(node) && node.nodeName === "template" && "content" in node;
}

function hasChildNodes(node: HtmlNode): node is HtmlParentNode {
  return "childNodes" in node && Array.isArray(node.childNodes);
}

function walkElements(root: HtmlNode, visit: (element: HtmlElement) => void): void {
  if (isElement(root)) visit(root);
  if (hasChildNodes(root)) {
    for (const child of root.childNodes) walkElements(child, visit);
  }
  if (isTemplate(root)) walkElements(root.content, visit);
}

function visibleText(node: HtmlNode): string {
  if (isTextNode(node)) return node.value;
  let out = "";
  if (hasChildNodes(node)) {
    for (const child of node.childNodes) out += visibleText(child);
  }
  if (isTemplate(node)) out += visibleText(node.content);
  return out;
}

function attrMap(element: HtmlElement): Map<string, string> {
  const out = new Map<string, string>();
  for (const attr of element.attrs) {
    const key = attr.prefix ? `${attr.prefix}:${attr.name}` : attr.name;
    out.set(key.toLowerCase(), attr.value);
  }
  return out;
}

function attrLine(element: HtmlElement, name: string): number {
  const loc = element.sourceCodeLocation;
  return loc?.attrs?.[name.toLowerCase()]?.startLine ?? loc?.startTag?.startLine ?? loc?.startLine ?? 1;
}

function elementLine(element: HtmlElement): number {
  const loc = element.sourceCodeLocation;
  return loc?.startTag?.startLine ?? loc?.startLine ?? 1;
}

const REMOTE_URL = /^(?:https?:)?\/\//i;
const NETWORK_RESOURCE_TAGS = new Set(["script", "link", "img", "source", "video", "audio"]);
const CONTROL_TAGS = new Set(["button", "input", "select", "textarea"]);
const JS_TOKEN = /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\/\/[^\n]*|\/\*[\s\S]*?\*\//g;

/** Replaces JS comments with equal newline counts so regex scans on `<script>` bodies keep exact line numbers. */
function stripJsCommentsPreserveLines(code: string): string {
  return code.replace(JS_TOKEN, (token) => {
    if (token.startsWith("//")) return "";
    if (token.startsWith("/*")) return token.replace(/[^\n]/g, "");
    return token;
  });
}

/** Replaces JS comments and string/template literals with equal newline counts so assignment checks ignore literal text. */
function stripJsCommentsAndStringsPreserveLines(code: string): string {
  return code.replace(JS_TOKEN, (token) => token.replace(/[^\n]/g, ""));
}

function findLineOffsets(text: string, pattern: RegExp, baseLine: number): number[] {
  const lines: number[] = [];
  const re = new RegExp(pattern.source, pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`);
  for (let match = re.exec(text); match !== null; match = re.exec(text)) {
    let line = baseLine;
    for (let i = 0; i < match.index; i += 1) {
      if (text.charCodeAt(i) === 10) line += 1;
    }
    lines.push(line);
    if (match[0].length === 0) re.lastIndex += 1;
  }
  return lines;
}

interface CssBlock {
  css: string;
  baseLine: number;
  context: "stylesheet" | "declarationList";
}

interface RuleColorPair {
  fg: string;
  bg: string;
  line: number;
}

interface CssScanSummary {
  stylesheetAsts: CssNode[];
  remoteCssLines: number[];
  transitionAllLines: number[];
  outlineNoneLines: number[];
  tinyTextLines: number[];
  hardcodedColorLines: Array<{ line: number; prop: string; value: string }>;
  cssVars: Array<{ name: string; value: string; line: number }>;
  ruleColorPairs: RuleColorPair[];
  hasAnimation: boolean;
  hasReducedMotion: boolean;
  hasFocusVisible: boolean;
  hasNarrowMedia: boolean;
}

const STRICT_COLOR_PROPS = new Set(["color", "background-color", "border-color"]);
const RAW_COLOR_LITERAL = /#[0-9a-f]{3,8}\b|\brgba?\(|\bhsla?\(|\boklch\(/i;
const TOKEN_FILE_RE = /(?:^|\/)(?:tokens\.css|[^/]+\.tokens\.css|[^/]+-tokens\.css)$/i;

function isTokenDefinitionSelector(prelude: string): boolean {
  const s = prelude.toLowerCase();
  return s.includes(":root") || s.includes("[data-theme") || s.includes(":host");
}

function parseCssSafe(css: string, context: "stylesheet" | "declarationList"): CssNode | null {
  if (!css.trim()) return null;
  try {
    return parseCss(css, { context, positions: true });
  } catch {
    return null;
  }
}

function scanCssBlocks(blocks: readonly CssBlock[], file: string): CssScanSummary {
  const summary: CssScanSummary = {
    stylesheetAsts: [],
    remoteCssLines: [],
    transitionAllLines: [],
    outlineNoneLines: [],
    tinyTextLines: [],
    hardcodedColorLines: [],
    cssVars: [],
    ruleColorPairs: [],
    hasAnimation: false,
    hasReducedMotion: false,
    hasFocusVisible: false,
    hasNarrowMedia: false,
  };

  const isTokenFile = TOKEN_FILE_RE.test(file);

  for (const block of blocks) {
    const ast = parseCssSafe(block.css, block.context);
    if (!ast) continue;
    if (block.context === "stylesheet") summary.stylesheetAsts.push(ast);
    const lineOf = (node: CssNode): number => block.baseLine + ((node.loc?.start.line ?? 1) - 1);

    // Inspect rule-level declarations so we know whether a declaration lives in :root and can pair fg/bg cleanly.
    const inspectRuleBlock = (ruleNode: CssNode, inTokenSelector: boolean) => {
      if (ruleNode.type !== "Block") return;
      let ruleColor: string | null = null;
      let ruleBg: string | null = null;
      let pairLine = lineOf(ruleNode);

      for (const child of ruleNode.children) {
        if (child.type !== "Declaration") continue;
        const prop = child.property.toLowerCase();
        const rawVal = generateCss(child.value).trim();
        const declLine = lineOf(child);

        if (prop.startsWith("--") && (inTokenSelector || isTokenFile)) {
          summary.cssVars.push({ name: child.property, value: rawVal, line: declLine });
          continue;
        }

        if (prop === "color") {
          ruleColor = rawVal;
          pairLine = declLine;
        } else if (prop === "background-color") {
          ruleBg = rawVal;
        }

        if (!inTokenSelector && !isTokenFile && STRICT_COLOR_PROPS.has(prop)) {
          if (!/\bvar\(/i.test(rawVal) && RAW_COLOR_LITERAL.test(rawVal)) {
            summary.hardcodedColorLines.push({ line: declLine, prop, value: rawVal });
          }
        }
      }

      if (ruleColor && ruleBg) {
        summary.ruleColorPairs.push({ fg: ruleColor, bg: ruleBg, line: pairLine });
      }
    };

    if (block.context === "declarationList" && ast.type === "DeclarationList") {
      let ruleColor: string | null = null;
      let ruleBg: string | null = null;
      for (const child of ast.children) {
        if (child.type !== "Declaration") continue;
        const prop = child.property.toLowerCase();
        const rawVal = generateCss(child.value).trim();
        const declLine = lineOf(child);
        if (prop === "color") ruleColor = rawVal;
        else if (prop === "background-color") ruleBg = rawVal;
        if (!isTokenFile && STRICT_COLOR_PROPS.has(prop) && !/\bvar\(/i.test(rawVal) && RAW_COLOR_LITERAL.test(rawVal)) {
          summary.hardcodedColorLines.push({ line: declLine, prop, value: rawVal });
        }
      }
      if (ruleColor && ruleBg) {
        summary.ruleColorPairs.push({ fg: ruleColor, bg: ruleBg, line: block.baseLine });
      }
    }

    walkCss(ast, (node) => {
      if (node.type === "Rule") {
        const sel = node.prelude ? generateCss(node.prelude) : "";
        inspectRuleBlock(node.block, isTokenDefinitionSelector(sel));
        return;
      }

      if (node.type === "Atrule") {
        const name = node.name.toLowerCase();
        if (name === "keyframes") {
          summary.hasAnimation = true;
        } else if (name === "media" && node.prelude) {
          const prelude = generateCss(node.prelude).toLowerCase();
          if (prelude.includes("prefers-reduced-motion")) summary.hasReducedMotion = true;
          if (prelude.includes("max-width") || prelude.includes("max-inline-size")) summary.hasNarrowMedia = true;
        } else if (name === "import" && node.prelude?.type === "AtrulePrelude") {
          const first = node.prelude.children.first;
          if (first?.type === "String" && REMOTE_URL.test(first.value.trim())) {
            summary.remoteCssLines.push(lineOf(first));
          }
        }
        return;
      }

      if (node.type === "Url") {
        if (REMOTE_URL.test(node.value.trim())) {
          summary.remoteCssLines.push(lineOf(node));
        }
        return;
      }

      if (node.type === "PseudoClassSelector" && node.name.toLowerCase() === "focus-visible") {
        summary.hasFocusVisible = true;
        return;
      }

      if (node.type === "Declaration") {
        const prop = node.property.toLowerCase();
        if (prop === "animation" || prop === "animation-name" || prop === "transition" || prop === "transition-property") {
          summary.hasAnimation = true;
        }
        if (prop === "transition" || prop === "transition-property") {
          let usesAll = false;
          walkCss(node.value, (child) => {
            if (child.type === "Identifier" && child.name.toLowerCase() === "all") usesAll = true;
          });
          if (usesAll) summary.transitionAllLines.push(lineOf(node));
        } else if (prop === "outline") {
          const val = generateCss(node.value).trim().toLowerCase();
          if (val === "none" || val === "0" || val === "0px" || /^none\b|^0\b/.test(val)) {
            summary.outlineNoneLines.push(lineOf(node));
          }
        } else if (prop === "font-size") {
          let tiny = false;
          walkCss(node.value, (child) => {
            if (child.type === "Dimension" && child.unit.toLowerCase() === "px" && Number(child.value) < 12) {
              tiny = true;
            }
          });
          if (tiny) summary.tinyTextLines.push(lineOf(node));
        }
      }
    });
  }

  return summary;
}

/** Whether a page's HTML (with inlined `<style>` / `style="..."`) actually reads CSS custom property `name` via `var(...)`. */
export function htmlUsesCssVariable(html: string, name: string): boolean {
  const doc = parse(html, { sourceCodeLocationInfo: true });
  const blocks: CssBlock[] = [];
  walkElements(doc, (element) => {
    const tag = element.tagName.toLowerCase();
    if (tag === "style") {
      blocks.push({ css: visibleText(element), baseLine: 1, context: "stylesheet" });
    }
    const style = element.attrs.find((attr) => !attr.prefix && attr.name.toLowerCase() === "style")?.value;
    if (style && style.includes("var(")) {
      blocks.push({ css: style, baseLine: 1, context: "declarationList" });
    }
  });
  for (const block of blocks) {
    const ast = parseCssSafe(block.css, block.context);
    if (!ast) continue;
    let found = false;
    walkCss(ast, (node) => {
      if (node.type === "Function" && node.name.toLowerCase() === "var") {
        const first = node.children.first;
        if (first?.type === "Identifier" && first.name === name) found = true;
      }
    });
    if (found) return true;
  }
  return false;
}

const MESSAGES = {
  networkResource: "loads a resource from the network; the canvas strips remote scripts, styles, fonts and images, so bundle it locally",
  networkCss: "references a remote URL from CSS; the canvas blocks it, so use a local asset",
  networkFetch: "calls fetch/XHR; the canvas blocks network requests, so prototype the result in memory",
  webStorage: "uses localStorage/sessionStorage; a sandboxed artboard has an opaque origin and throws SecurityError — keep local state in memory or share cross-artboard state via window.__dcState",
  dcStateOverwrite: "directly overwrites window.__dcState, breaking the canvas shared state bridge; call window.__dcState.set() or window.__dcState.patch() instead",
  unlabeledControl: "interactive button control has no accessible label; add visible text, aria-label, title, aria-labelledby, <img alt>, or <svg><title>",
  imageAlt: "<img> has no alt attribute; use alt=\"\" for decoration or write the description",
  missingDcId: "page has no data-dc-id; name the sections and controls the user will comment on",
  missingControlDcId: "button/form control has no data-dc-id; every clickable element needs one so the user's comments can anchor on it",
  transitionAll: "transition: all animates every property; name transform or opacity instead",
  reducedMotion: "page animates but has no @media (prefers-reduced-motion: reduce) rule; add a fallback",
  outlineNone: "removes focus outline without a :focus-visible replacement; keyboard users lose the focus ring",
  tinyText: "font-size is below 12px; labels and captions should stay at 12px or more",
  viewportMeta: "page reflows to the phone's width, so it needs <meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">",
  zoomDisabled: "viewport disables pinch-zoom (user-scalable=no or maximum-scale=1); remove zoom restrictions for accessibility",
  nonSemanticClick: "<div>/<span> uses an inline click handler without an interactive ARIA role; use <button> or <a> instead",
  tailwindArbitrary: "class contains a Tailwind arbitrary magic value; bind a CSS token variable (var(--...)) or standard scale class instead",
  hardcodedColor: "hardcoded color literal outside :root tokens; define a semantic custom property in :root/tokens.css and reference it via var(--...)",
  // i18n-ignore
  phoneLayout: "artboard has no fixed height, so the phone viewer's 手机 view reflows it to ~390px wide, but the design has no narrow-screen media query; add responsive CSS (e.g. @media (max-width: 820px): grids stack to one column, sidebars become a top bar, tables scroll inside their card, no horizontal body overflow) or give the artboard a height if it must stay at its designed size",
} as const;

const HINTS = {
  networkResource: "Inline or bundle local CSS/JS/images/fonts inside the design folder instead of remote URLs.",
  networkCss: "Replace the remote CSS URL with a local asset or inline data URI.",
  networkFetch: "Mock the payload in memory or share cross-artboard state via window.__dcState.",
  webStorage: "Replace localStorage/sessionStorage with in-memory variables or window.__dcState.",
  dcStateOverwrite: "Never reassign window.__dcState or globalThis.__dcState; update shared cross-artboard state via window.__dcState.set(key, value) or window.__dcState.patch(partial).",
  unlabeledControl: "Add visible text, a non-empty aria-label/title/aria-labelledby, <img alt>, or <svg><title> to the control.",
  imageAlt: "Add alt=\"...\" describing the image (or alt=\"\" if purely decorative).",
  missingDcId: "Add stable data-dc-id attributes to main sections, cards, and interactive controls.",
  missingControlDcId: "Add data-dc-id=\"<short-id>\" to this interactive control so comments can anchor reliably.",
  transitionAll: "Transition only compositor-friendly properties such as transform and opacity.",
  reducedMotion: "Add @media (prefers-reduced-motion: reduce) { *, *::before, *::after { animation-duration: 0.01ms !important; transition-duration: 0.01ms !important; } }.",
  outlineNone: "Add a :focus-visible rule with a visible >= 2px outline or ring.",
  tinyText: "Raise font-size to at least 12px for labels/captions and >= 14px for body copy.",
  viewportMeta: "Add <meta name=\"viewport\" content=\"width=device-width, initial-scale=1\"> inside <head>.",
  zoomDisabled: "Remove user-scalable=no and maximum-scale=1 from the viewport meta content.",
  nonSemanticClick: "Replace the clickable <div>/<span> with a native <button type=\"button\"> or <a href>, or add an interactive ARIA role.",
  tailwindArbitrary: "Replace the arbitrary bracket value with a semantic CSS token var(--...) or standard utility scale.",
  hardcodedColor: "Move the color into :root / tokens.css as a custom property and reference it via var(--...).",
  phoneLayout: "Add a narrow-screen @media (max-width: 820px) block that stacks multi-column grids and prevents horizontal overflow.",
} as const;

const INTERACTIVE_ROLES = new Set(["button", "link", "tab", "option", "menuitem", "checkbox", "radio", "switch"]);
const DC_STATE_OVERWRITE_RE = /\b(?:window|globalThis)\.__dcState\s*=(?!=)/;
const TAILWIND_ARBITRARY_RE = /(?:^|\s)([a-z0-9:/!-]+-\[(?!var\(--)[^\]]+\])/gi;
const INERT_LABEL_TAGS = new Set(["script", "style", "defs", "desc", "metadata"]);
const NON_VISUAL_TAGS = new Set(["script", "style", "template", "link", "meta", "noscript"]);
const TOP_BAR_HINT_RE = /(?:^|[-_\s])(?:topbar|top-bar|navbar|nav-bar|nav|tabs|tabbar|tab-bar|header|toolbar|masthead|shell|chrome|switcher|page-nav|artboard-nav|doc-nav)(?:$|[-_\s])/i;
const REPLAY_MOTION_RE = /(?:重播|回放|重新播放|再播|播放).{0,4}(?:动效|动画|演示)|(?:动效|动画).{0,4}(?:重播|回放)|replay[\s_-]*(?:motion|anim(?:ation)?)|restart[\s_-]*(?:motion|anim(?:ation)?)|dc:replay/i;
const THEME_TOGGLE_RE = /(?:切换|更改|转换).{0,4}(?:主题|深浅|暗黑|夜间|明暗)|(?:深色|浅色|暗黑|夜间|日间|深浅)模式|toggle[\s_-]*theme|switch[\s_-]*theme|theme[\s_-]*toggle|dark[\s/_-]*light/i;

function isButtonRole(attrs: ReadonlyMap<string, string>): boolean {
  const role = (attrs.get("role") ?? "").trim().toLowerCase();
  if (!role) return false;
  return role.split(/\s+/).includes("button");
}

function hasAccessibleControlLabel(element: HtmlElement, attrs: ReadonlyMap<string, string>): boolean {
  if ((attrs.get("aria-label") ?? "").trim() !== "") return true;
  if ((attrs.get("aria-labelledby") ?? "").trim() !== "") return true;
  if ((attrs.get("title") ?? "").trim() !== "") return true;

  let found = false;
  const visit = (node: HtmlNode, insideSvg: boolean) => {
    if (found) return;
    if (isTextNode(node)) {
      if (node.value.trim() !== "") found = true;
      return;
    }
    if (!isElement(node)) return;
    const tag = node.tagName.toLowerCase();
    if (INERT_LABEL_TAGS.has(tag)) return;
    const cAttrs = attrMap(node);
    if (tag === "img") {
      if ((cAttrs.get("alt") ?? "").trim() !== "") found = true;
      return;
    }
    if (tag === "svg") {
      if ((cAttrs.get("aria-label") ?? "").trim() !== "" || (cAttrs.get("title") ?? "").trim() !== "") {
        found = true;
        return;
      }
      if (hasChildNodes(node)) {
        for (const child of node.childNodes) visit(child, true);
      }
      return;
    }
    if (insideSvg && tag === "title") {
      if (visibleText(node).trim() !== "") found = true;
      return;
    }
    if (hasChildNodes(node)) {
      for (const child of node.childNodes) visit(child, insideSvg);
    }
  };

  if (hasChildNodes(element)) {
    for (const child of element.childNodes) visit(child, false);
  }
  return found;
}

function elementContainsPageContent(root: HtmlElement): boolean {
  let hit = false;
  const rootTag = root.tagName.toLowerCase();
  // A generic wrapper <div> containing <header>/<nav> alongside sibling content blocks is a page container, not a top bar.
  if (rootTag !== "header" && rootTag !== "nav") {
    const kids = visualElementChildren(root);
    if (kids.length >= 2 && kids.some((k) => {
      const kt = k.tagName.toLowerCase();
      return kt === "header" || kt === "nav";
    })) {
      return true;
    }
  }
  const visit = (node: HtmlElement, depth: number) => {
    if (hit) return;
    const tag = node.tagName.toLowerCase();
    if (depth > 0 && (tag === "main" || tag === "article" || tag === "section" || tag === "table")) {
      hit = true;
      return;
    }
    if (tag === "svg") {
      const attrs = attrMap(node);
      const w = Number.parseFloat(attrs.get("width") ?? "");
      const vb = attrs.get("viewbox") ?? "";
      const vbNums = vb.match(/\d+(?:\.\d+)?/g);
      const vbW = vbNums && vbNums.length === 4 ? Number(vbNums[2]) : 0;
      const hasText = hasElementDescendantTag(node, "text");
      if (hasText || (Number.isFinite(w) && w > 100) || vbW > 100) {
        hit = true;
        return;
      }
    }
    if (hasChildNodes(node)) {
      for (const child of node.childNodes) {
        if (isElement(child)) visit(child, depth + 1);
      }
    }
  };
  visit(root, 0);
  return hit;
}

function hasElementDescendantTag(root: HtmlElement, targetTag: string): boolean {
  if (!hasChildNodes(root)) return false;
  for (const child of root.childNodes) {
    if (!isElement(child)) continue;
    if (child.tagName.toLowerCase() === targetTag) return true;
    if (hasElementDescendantTag(child, targetTag)) return true;
  }
  return false;
}

function isDescendantOf(node: HtmlElement, ancestor: HtmlElement): boolean {
  let cur = node.parentNode;
  while (cur && isElement(cur)) {
    if (cur === ancestor) return true;
    cur = cur.parentNode;
  }
  return false;
}

function visualElementChildren(parent: HtmlElement): HtmlElement[] {
  if (!hasChildNodes(parent)) return [];
  const out: HtmlElement[] = [];
  for (const child of parent.childNodes) {
    if (!isElement(child)) continue;
    if (NON_VISUAL_TAGS.has(child.tagName.toLowerCase())) continue;
    out.push(child);
  }
  return out;
}

function looksLikeTopBar(element: HtmlElement, isFirstChild: boolean): boolean {
  const tag = element.tagName.toLowerCase();
  if (tag === "footer" || tag === "main" || tag === "aside") return false;
  if (elementContainsPageContent(element)) return false;
  if (tag === "header" || tag === "nav") return true;
  const attrs = attrMap(element);
  const role = (attrs.get("role") ?? "").trim().toLowerCase();
  if (role === "banner" || role === "navigation" || role === "tablist" || role === "toolbar") return true;
  const ident = `${attrs.get("class") ?? ""} ${attrs.get("id") ?? ""} ${attrs.get("data-dc-id") ?? ""}`;
  if (TOP_BAR_HINT_RE.test(ident)) return true;
  return isFirstChild;
}

function collectTopBarCandidates(body: HtmlElement): HtmlElement[] {
  const candidates: HtmlElement[] = [];
  const level1 = visualElementChildren(body);
  for (let i = 0; i < level1.length; i += 1) {
    const el1 = level1[i]!;
    if (looksLikeTopBar(el1, i === 0)) {
      candidates.push(el1);
      continue;
    }
    // Check Level 2 children inside a top-level wrapper container (e.g. <div class="page"> / <main>).
    const tag1 = el1.tagName.toLowerCase();
    if (tag1 === "footer" || tag1 === "aside") continue;
    const level2 = visualElementChildren(el1);
    for (let j = 0; j < level2.length; j += 1) {
      const el2 = level2[j]!;
      if (looksLikeTopBar(el2, j === 0)) {
        candidates.push(el2);
      }
    }
  }
  // Deduplicate nested candidates so `<header><nav>` is inspected once as `<header>`.
  return candidates.filter((cand) => !candidates.some((other) => other !== cand && isDescendantOf(cand, other)));
}

function isCrossPageTarget(hrefRaw: string, artboardTargets: ReadonlySet<string>): boolean {
  const href = hrefRaw.trim();
  if (!href || href.startsWith("#")) return false;
  if (/^(?:javascript:|mailto:|tel:|https?:|\/\/)/i.test(href)) return false;
  const clean = (href.split(/[?#]/, 1)[0] ?? "").trim();
  if (!clean) return false;
  if (/\.html?$/i.test(clean)) return true;
  const base = clean.includes("/") ? clean.slice(clean.lastIndexOf("/") + 1) : clean;
  return artboardTargets.has(clean) || artboardTargets.has(base);
}

function checkDuplicatePageShell(
  elements: readonly HtmlElement[],
  archetype: DesignArchetype | undefined,
  artboardCount: number,
  artboardTargets: readonly string[],
  push: (line: number, rule: string, level: FindingLevel, category: FindingCategory, message: string, hint?: string) => void,
): void {
  // Strictly skip UI prototypes (real app shells, sidebars, tabs, and Motion Lab controls live there).
  if (archetype !== "diagram" && archetype !== "spec") return;
  const body = elements.find((el) => el.tagName.toLowerCase() === "body");
  if (!body) return;

  const targetSet = new Set(artboardTargets);
  const topBars = collectTopBarCandidates(body);

  for (const bar of topBars) {
    let crossPageCount = 0;
    const seenButtons = new Set<HtmlElement>();

    walkElements(bar, (node) => {
      const tag = node.tagName.toLowerCase();
      const attrs = attrMap(node);

      const dcLink = (attrs.get("data-dc-link") ?? "").trim();
      const href = attrs.get("href") ?? "";
      const hasDcLink = dcLink !== "" && !dcLink.startsWith("#");
      const hasHtmlHref = tag === "a" && isCrossPageTarget(href, targetSet);
      if (hasDcLink || hasHtmlHref) {
        crossPageCount += 1;
      }

      if ((tag === "button" || isButtonRole(attrs)) && !seenButtons.has(node)) {
        seenButtons.add(node);
        const label = (visibleText(node).replace(/\s+/g, " ").trim() || attrs.get("aria-label") || attrs.get("title") || "").trim();
        const probe = [
          label,
          attrs.get("aria-label") ?? "",
          attrs.get("title") ?? "",
          attrs.get("data-dc-id") ?? "",
          attrs.get("id") ?? "",
          attrs.get("onclick") ?? "",
        ].join(" ");
        if (REPLAY_MOTION_RE.test(probe)) {
          push(
            elementLine(node),
            "duplicate-page-shell",
            "warn",
            "html",
            `top bar includes a redundant replay-motion button ("${label || "replay"}") inside a ${archetype} artboard; the canvas host already provides motion playback controls`,
            "Remove the redundant replay-motion button from the artboard header so the artboard stays focused on content.",
          );
        } else if (THEME_TOGGLE_RE.test(probe)) {
          push(
            elementLine(node),
            "duplicate-page-shell",
            "warn",
            "html",
            `top bar includes a redundant theme-toggle button ("${label || "theme"}") inside a ${archetype} artboard; the canvas host already manages theme chrome`,
            "Remove the redundant theme-toggle button from the artboard header and rely on the canvas host chrome.",
          );
        }
      }
    });

    if (crossPageCount >= 3) {
      const level: FindingLevel = artboardCount > 1 ? "error" : "warn";
      push(
        elementLine(bar),
        "duplicate-page-shell",
        level,
        "html",
        `top bar embeds ${crossPageCount} cross-page navigation links (.html / data-dc-link) inside a ${archetype} artboard; the canvas host already provides artboard tabs and chapter switching`,
        "Remove the duplicated 01..N page tab navigation bar from the artboard; keep only pure diagram/spec content (in-page #anchor links remain allowed).",
      );
    }
  }
}

type HtmlCheckSource = Extract<CheckSource, { html: string }>;

interface HtmlParseResult {
  elements: HtmlElement[];
  cssBlocks: CssBlock[];
}

interface ScriptSnippet {
  baseLine: number;
  code: string;
  codeWithoutStrings: string;
}

export interface CheckContext {
  readonly sources: readonly CheckSource[];
  readonly targetSources: readonly CheckSource[];
  readonly targetHtmlSources: readonly HtmlCheckSource[];
  readonly options: CheckOptions;
  readonly archetype: DesignArchetype | undefined;
  readonly artboardCount: number;
  readonly artboardTargets: readonly string[];
  readonly artboardFile: string | undefined;
  /** Lazily parses and caches HTML elements for an HTML source. */
  getHtmlElements(source: HtmlCheckSource): readonly HtmlElement[];
  /** Lazily caches normalized lowercase attribute maps for an HTML element. */
  getAttrs(element: HtmlElement): ReadonlyMap<string, string>;
  /** Lazily extracts comment-stripped `<script>` and inline `on*` snippets for an HTML source. */
  getScriptSnippets(source: HtmlCheckSource): readonly ScriptSnippet[];
  /** Lazily scans CSS blocks for a source (skipped entirely when no active rule needs CSS). */
  getCssSummary(source: CheckSource): CssScanSummary;
  /** Lazily parses external `.css` stylesheet ASTs shared across HTML artboards. */
  getSharedStylesheetAsts(): readonly CssNode[];
  /** Lazily collects `:root`/token CSS variables from target sources and shared stylesheets. */
  getAllCssVars(): ReadonlyMap<string, CssVarEntry>;
  /** Lazily checks whether any page or linked stylesheet defines a narrow-screen media query. */
  hasNarrowLayout(): boolean;
  /** Reports one finding into the run's output buffer. */
  report(finding: Finding): void;
}

export interface CheckRule {
  readonly id: string;
  readonly category: FindingCategory;
  run(ctx: CheckContext): readonly Finding[] | void;
}

const EMPTY_CSS_SUMMARY: CssScanSummary = {
  stylesheetAsts: [],
  remoteCssLines: [],
  transitionAllLines: [],
  outlineNoneLines: [],
  tinyTextLines: [],
  hardcodedColorLines: [],
  cssVars: [],
  ruleColorPairs: [],
  hasAnimation: false,
  hasReducedMotion: false,
  hasFocusVisible: false,
  hasNarrowMedia: false,
};

function parseHtmlSource(source: HtmlCheckSource): HtmlParseResult {
  const doc = source.parsedDoc ?? parse(source.html, { sourceCodeLocationInfo: true });
  const elements: HtmlElement[] = [];
  const cssBlocks: CssBlock[] = [];
  walkElements(doc, (element) => {
    if (!element.sourceCodeLocation?.startTag) return;
    elements.push(element);
    const tag = element.tagName.toLowerCase();
    if (tag === "style") {
      const contentStartLine = element.sourceCodeLocation.startTag.endLine;
      cssBlocks.push({ css: visibleText(element), baseLine: contentStartLine, context: "stylesheet" });
    }
    const style = element.attrs.find((attr) => !attr.prefix && attr.name.toLowerCase() === "style")?.value;
    if (style) {
      cssBlocks.push({ css: style, baseLine: attrLine(element, "style"), context: "declarationList" });
    }
  });
  return { elements, cssBlocks };
}

function makeFinding(
  file: string,
  line: number,
  rule: string,
  level: FindingLevel,
  category: FindingCategory,
  message: string,
  hint?: string,
): Finding {
  return { file, line, rule, level, category, message, ...(hint ? { hint } : {}) };
}

/** Pre-filterable registry of all deterministic canvas quality-gate rules. */
export const CHECK_RULES: readonly CheckRule[] = Object.freeze([
  // --- HTML rules ---
  {
    id: "tailwind-arbitrary",
    category: "html",
    run(ctx) {
      for (const source of ctx.targetHtmlSources) {
        for (const element of ctx.getHtmlElements(source)) {
          const classAttr = ctx.getAttrs(element).get("class");
          if (!classAttr) continue;
          TAILWIND_ARBITRARY_RE.lastIndex = 0;
          let m: RegExpExecArray | null;
          while ((m = TAILWIND_ARBITRARY_RE.exec(classAttr)) !== null) {
            ctx.report(
              makeFinding(
                source.file,
                attrLine(element, "class"),
                "tailwind-arbitrary",
                "warn",
                "html",
                `${MESSAGES.tailwindArbitrary}: "${m[1]}"`,
                HINTS.tailwindArbitrary,
              ),
            );
          }
        }
      }
    },
  },
  {
    id: "network-resource",
    category: "html",
    run(ctx) {
      for (const source of ctx.targetHtmlSources) {
        for (const element of ctx.getHtmlElements(source)) {
          const tag = element.tagName.toLowerCase();
          if (!NETWORK_RESOURCE_TAGS.has(tag)) continue;
          const attrs = ctx.getAttrs(element);
          for (const key of ["src", "href"]) {
            const val = attrs.get(key);
            if (val !== undefined && REMOTE_URL.test(val.trim())) {
              ctx.report(makeFinding(source.file, attrLine(element, key), "network-resource", "error", "html", MESSAGES.networkResource, HINTS.networkResource));
            }
          }
        }
      }
    },
  },
  {
    id: "network-fetch",
    category: "html",
    run(ctx) {
      for (const source of ctx.targetHtmlSources) {
        for (const snippet of ctx.getScriptSnippets(source)) {
          for (const line of findLineOffsets(snippet.code, /\b(?:fetch|XMLHttpRequest)\s*\(/, snippet.baseLine)) {
            ctx.report(makeFinding(source.file, line, "network-fetch", "error", "html", MESSAGES.networkFetch, HINTS.networkFetch));
          }
        }
      }
    },
  },
  {
    id: "web-storage",
    category: "html",
    run(ctx) {
      for (const source of ctx.targetHtmlSources) {
        for (const snippet of ctx.getScriptSnippets(source)) {
          for (const line of findLineOffsets(snippet.code, /\b(?:localStorage|sessionStorage)\b/, snippet.baseLine)) {
            ctx.report(makeFinding(source.file, line, "web-storage", "error", "html", MESSAGES.webStorage, HINTS.webStorage));
          }
        }
      }
    },
  },
  {
    id: "dc-state-overwrite",
    category: "html",
    run(ctx) {
      for (const source of ctx.targetHtmlSources) {
        for (const snippet of ctx.getScriptSnippets(source)) {
          for (const line of findLineOffsets(snippet.codeWithoutStrings, DC_STATE_OVERWRITE_RE, snippet.baseLine)) {
            ctx.report(makeFinding(source.file, line, "dc-state-overwrite", "error", "html", MESSAGES.dcStateOverwrite, HINTS.dcStateOverwrite));
          }
        }
      }
    },
  },
  {
    id: "missing-control-dc-id",
    category: "html",
    run(ctx) {
      for (const source of ctx.targetHtmlSources) {
        for (const element of ctx.getHtmlElements(source)) {
          const tag = element.tagName.toLowerCase();
          if (CONTROL_TAGS.has(tag) && !ctx.getAttrs(element).has("data-dc-id")) {
            ctx.report(makeFinding(source.file, elementLine(element), "missing-control-dc-id", "warn", "html", MESSAGES.missingControlDcId, HINTS.missingControlDcId));
          }
        }
      }
    },
  },
  {
    id: "missing-dc-id",
    category: "html",
    run(ctx) {
      for (const source of ctx.targetHtmlSources) {
        const hasAnyDcId = ctx.getHtmlElements(source).some((el) => ctx.getAttrs(el).has("data-dc-id"));
        if (!hasAnyDcId) {
          ctx.report(makeFinding(source.file, 1, "missing-dc-id", "warn", "html", MESSAGES.missingDcId, HINTS.missingDcId));
        }
      }
    },
  },
  {
    id: "viewport-meta",
    category: "html",
    run(ctx) {
      for (const source of ctx.targetHtmlSources) {
        if (source.reflow !== true) continue;
        const hasViewportMeta = ctx.getHtmlElements(source).some((el) => {
          if (el.tagName.toLowerCase() !== "meta") return false;
          return (ctx.getAttrs(el).get("name") ?? "").trim().toLowerCase() === "viewport";
        });
        if (!hasViewportMeta) {
          ctx.report(makeFinding(source.file, 1, "viewport-meta", "warn", "html", MESSAGES.viewportMeta, HINTS.viewportMeta));
        }
      }
    },
  },
  {
    id: "phone-layout",
    category: "html",
    run(ctx) {
      const reflowSources = ctx.targetHtmlSources.filter((source) => source.reflow === true);
      if (reflowSources.length === 0) return;
      if (ctx.hasNarrowLayout()) return;
      for (const source of reflowSources) {
        ctx.report(makeFinding(source.file, 1, "phone-layout", "error", "html", MESSAGES.phoneLayout, HINTS.phoneLayout));
      }
    },
  },
  {
    id: "duplicate-page-shell",
    category: "html",
    run(ctx) {
      if (ctx.archetype !== "diagram" && ctx.archetype !== "spec") return;
      for (const source of ctx.targetHtmlSources) {
        const elements = ctx.getHtmlElements(source);
        checkDuplicatePageShell(elements, ctx.archetype, ctx.artboardCount, ctx.artboardTargets, (line, rule, level, category, message, hint) => {
          ctx.report(makeFinding(source.file, line, rule, level, category, message, hint));
        });
      }
    },
  },

  // --- Accessibility (a11y) rules ---
  {
    id: "zoom-disabled",
    category: "a11y",
    run(ctx) {
      for (const source of ctx.targetHtmlSources) {
        for (const element of ctx.getHtmlElements(source)) {
          if (element.tagName.toLowerCase() !== "meta") continue;
          const attrs = ctx.getAttrs(element);
          if ((attrs.get("name") ?? "").trim().toLowerCase() !== "viewport") continue;
          const content = attrs.get("content") ?? "";
          if (/user-scalable\s*=\s*(?:no|0)|maximum-scale\s*=\s*1(?:\.0+)?\b/i.test(content)) {
            ctx.report(makeFinding(source.file, attrLine(element, "content"), "zoom-disabled", "error", "a11y", MESSAGES.zoomDisabled, HINTS.zoomDisabled));
          }
        }
      }
    },
  },
  {
    id: "non-semantic-click",
    category: "a11y",
    run(ctx) {
      for (const source of ctx.targetHtmlSources) {
        for (const element of ctx.getHtmlElements(source)) {
          const tag = element.tagName.toLowerCase();
          if (tag !== "div" && tag !== "span") continue;
          const attrs = ctx.getAttrs(element);
          if (!attrs.has("onclick")) continue;
          const role = (attrs.get("role") ?? "").trim().toLowerCase();
          if (!INTERACTIVE_ROLES.has(role)) {
            ctx.report(makeFinding(source.file, attrLine(element, "onclick"), "non-semantic-click", "warn", "a11y", MESSAGES.nonSemanticClick, HINTS.nonSemanticClick));
          }
        }
      }
    },
  },
  {
    id: "unlabeled-control",
    category: "a11y",
    run(ctx) {
      for (const source of ctx.targetHtmlSources) {
        for (const element of ctx.getHtmlElements(source)) {
          const tag = element.tagName.toLowerCase();
          const attrs = ctx.getAttrs(element);
          if (tag === "button" || isButtonRole(attrs)) {
            if (!hasAccessibleControlLabel(element, attrs)) {
              ctx.report(makeFinding(source.file, elementLine(element), "unlabeled-control", "error", "a11y", MESSAGES.unlabeledControl, HINTS.unlabeledControl));
            }
          }
        }
      }
    },
  },
  {
    id: "image-alt",
    category: "a11y",
    run(ctx) {
      for (const source of ctx.targetHtmlSources) {
        for (const element of ctx.getHtmlElements(source)) {
          if (element.tagName.toLowerCase() === "img" && !ctx.getAttrs(element).has("alt")) {
            ctx.report(makeFinding(source.file, elementLine(element), "image-alt", "warn", "a11y", MESSAGES.imageAlt, HINTS.imageAlt));
          }
        }
      }
    },
  },
  {
    id: "outline-none",
    category: "a11y",
    run(ctx) {
      for (const source of ctx.targetSources) {
        const cssSummary = ctx.getCssSummary(source);
        if (cssSummary.outlineNoneLines.length > 0 && !cssSummary.hasFocusVisible) {
          for (const line of cssSummary.outlineNoneLines) {
            ctx.report(makeFinding(source.file, line, "outline-none", "warn", "a11y", MESSAGES.outlineNone, HINTS.outlineNone));
          }
        }
      }
    },
  },

  // --- SVG rule ---
  {
    id: "svg-audit",
    category: "svg",
    run(ctx) {
      for (const source of ctx.targetHtmlSources) {
        const elements = ctx.getHtmlElements(source);
        if (!elements.some((el) => el.tagName.toLowerCase() === "svg")) continue;
        const cssSummary = ctx.getCssSummary(source);
        const svgFindings = auditSvgElements(
          elements,
          [...ctx.getSharedStylesheetAsts(), ...cssSummary.stylesheetAsts],
          source.file,
          { cssVars: ctx.getAllCssVars() },
        );
        for (const finding of svgFindings) ctx.report(finding);
      }
    },
  },

  // --- CSS rules ---
  {
    id: "network-css",
    category: "css",
    run(ctx) {
      for (const source of ctx.targetSources) {
        for (const line of ctx.getCssSummary(source).remoteCssLines) {
          ctx.report(makeFinding(source.file, line, "network-css", "error", "css", MESSAGES.networkCss, HINTS.networkCss));
        }
      }
    },
  },
  {
    id: "transition-all",
    category: "css",
    run(ctx) {
      for (const source of ctx.targetSources) {
        for (const line of ctx.getCssSummary(source).transitionAllLines) {
          ctx.report(makeFinding(source.file, line, "transition-all", "warn", "css", MESSAGES.transitionAll, HINTS.transitionAll));
        }
      }
    },
  },
  {
    id: "reduced-motion",
    category: "css",
    run(ctx) {
      for (const source of ctx.targetSources) {
        const cssSummary = ctx.getCssSummary(source);
        if (cssSummary.hasAnimation && !cssSummary.hasReducedMotion) {
          ctx.report(makeFinding(source.file, 1, "reduced-motion", "warn", "css", MESSAGES.reducedMotion, HINTS.reducedMotion));
        }
      }
    },
  },
  {
    id: "tiny-text",
    category: "css",
    run(ctx) {
      for (const source of ctx.targetSources) {
        for (const line of ctx.getCssSummary(source).tinyTextLines) {
          ctx.report(makeFinding(source.file, line, "tiny-text", "warn", "css", MESSAGES.tinyText, HINTS.tinyText));
        }
      }
    },
  },

  // --- Color & token rules ---
  {
    id: "rule-contrast",
    category: "color",
    run(ctx) {
      for (const source of ctx.targetSources) {
        const cssSummary = ctx.getCssSummary(source);
        if (cssSummary.ruleColorPairs.length === 0) continue;
        const allCssVars = ctx.getAllCssVars();
        for (const pair of cssSummary.ruleColorPairs) {
          const issue = auditRuleContrast(pair.fg, pair.bg, allCssVars, source.file, pair.line);
          if (issue) ctx.report(issue);
        }
      }
    },
  },
  {
    id: "hardcoded-color",
    category: "color",
    run(ctx) {
      if (ctx.archetype !== "ui") return;
      for (const source of ctx.targetSources) {
        for (const item of ctx.getCssSummary(source).hardcodedColorLines) {
          ctx.report(
            makeFinding(
              source.file,
              item.line,
              "hardcoded-color",
              "warn",
              "color",
              `${MESSAGES.hardcodedColor} (${item.prop}: ${item.value})`,
              HINTS.hardcodedColor,
            ),
          );
        }
      }
    },
  },
  {
    id: "semantic-tokens",
    category: "color",
    run(ctx) {
      const tokenFindings = auditSemanticTokens(ctx.getAllCssVars());
      for (const finding of tokenFindings) {
        if (ctx.artboardFile && finding.file !== ctx.artboardFile) continue;
        ctx.report(finding);
      }
    },
  },
]);

/**
 * Checks pages and stylesheets of a design through a pre-filtered `CheckRule[]` registry.
 * Both `options.categories` and `options.artboardFile` filter BEFORE executing rules so unrequested
 * categories (and their SVG/CSS/HTML parsers) and non-matching artboards are skipped completely.
 */
export function checkPages(sources: readonly CheckSource[], options: CheckOptions = {}): Finding[] {
  const registry = options.rules ?? CHECK_RULES;
  const allowedCategories = options.categories && options.categories.length > 0 ? new Set(options.categories) : null;
  const activeRules = allowedCategories
    ? registry.filter((rule) => allowedCategories.has(rule.category))
    : registry;
  if (activeRules.length === 0) return [];

  const targetSources = options.artboardFile
    ? sources.filter((source) => source.file === options.artboardFile)
    : sources;
  if (targetSources.length === 0) return [];

  const targetHtmlSources = targetSources.filter((source): source is HtmlCheckSource => source.css === undefined);
  const externalCssSources = sources.filter((source) => source.css !== undefined);
  const allHtmlFiles = sources.filter((source) => source.css === undefined).map((source) => source.file);
  const effectiveArtboardCount = options.artboardCount ?? allHtmlFiles.length;
  const effectiveArtboardTargets = options.artboardTargets ?? allHtmlFiles;

  const htmlCache = new Map<CheckSource, HtmlParseResult>();
  const attrCache = new WeakMap<HtmlElement, Map<string, string>>();
  const scriptCache = new Map<CheckSource, ScriptSnippet[]>();
  const cssCache = new Map<CheckSource, CssScanSummary>();
  let sharedStylesheetAstsCache: CssNode[] | null = null;
  let allCssVarsCache: Map<string, CssVarEntry> | null = null;
  let hasNarrowLayoutCache: boolean | null = null;

  const getHtmlParsed = (source: HtmlCheckSource): HtmlParseResult => {
    let parsed = htmlCache.get(source);
    if (!parsed) {
      parsed = parseHtmlSource(source);
      htmlCache.set(source, parsed);
    }
    return parsed;
  };

  const getAttrs = (element: HtmlElement): ReadonlyMap<string, string> => {
    let cached = attrCache.get(element);
    if (!cached) {
      cached = attrMap(element);
      attrCache.set(element, cached);
    }
    return cached;
  };

  const getScriptSnippets = (source: HtmlCheckSource): readonly ScriptSnippet[] => {
    let cached = scriptCache.get(source);
    if (!cached) {
      cached = [];
      for (const element of getHtmlParsed(source).elements) {
        const tag = element.tagName.toLowerCase();
        if (tag === "script") {
          for (const node of element.childNodes) {
            if (!isTextNode(node)) continue;
            cached.push({
              baseLine: node.sourceCodeLocation?.startLine ?? elementLine(element),
              code: stripJsCommentsPreserveLines(node.value),
              codeWithoutStrings: stripJsCommentsAndStringsPreserveLines(node.value),
            });
          }
        }
        for (const [key, val] of getAttrs(element)) {
          if (!key.startsWith("on") || key.length <= 2) continue;
          cached.push({
            baseLine: attrLine(element, key),
            code: stripJsCommentsPreserveLines(val),
            codeWithoutStrings: stripJsCommentsAndStringsPreserveLines(val),
          });
        }
      }
      scriptCache.set(source, cached);
    }
    return cached;
  };

  const getCssSummary = (source: CheckSource): CssScanSummary => {
    let summary = cssCache.get(source);
    if (!summary) {
      if (source.css !== undefined) {
        summary = source.css.trim()
          ? scanCssBlocks([{ css: source.css, baseLine: 1, context: "stylesheet" }], source.file)
          : EMPTY_CSS_SUMMARY;
      } else {
        const blocks = getHtmlParsed(source).cssBlocks;
        summary = blocks.length > 0 ? scanCssBlocks(blocks, source.file) : EMPTY_CSS_SUMMARY;
      }
      cssCache.set(source, summary);
    }
    return summary;
  };

  const getSharedStylesheetAsts = (): readonly CssNode[] => {
    if (!sharedStylesheetAstsCache) {
      sharedStylesheetAstsCache = [];
      for (const cssSource of externalCssSources) {
        sharedStylesheetAstsCache.push(...getCssSummary(cssSource).stylesheetAsts);
      }
    }
    return sharedStylesheetAstsCache;
  };

  const getAllCssVars = (): ReadonlyMap<string, CssVarEntry> => {
    if (!allCssVarsCache) {
      allCssVarsCache = new Map<string, CssVarEntry>();
      // Collect CSS vars from target sources plus shared external stylesheets without parsing skipped HTML artboards.
      const varSources = new Set<CheckSource>([...targetSources, ...externalCssSources]);
      for (const source of varSources) {
        for (const v of getCssSummary(source).cssVars) {
          allCssVarsCache.set(v.name, { value: v.value, file: source.file, line: v.line });
        }
      }
    }
    return allCssVarsCache;
  };

  const hasNarrowLayout = (): boolean => {
    if (hasNarrowLayoutCache !== null) return hasNarrowLayoutCache;
    // Check target sources first, then shared stylesheets, and only fall back to other HTML sources if still false.
    const ordered = new Set<CheckSource>([...targetSources, ...externalCssSources, ...sources]);
    for (const source of ordered) {
      if (getCssSummary(source).hasNarrowMedia) {
        hasNarrowLayoutCache = true;
        return true;
      }
    }
    hasNarrowLayoutCache = false;
    return false;
  };

  const findings: Finding[] = [];
  const ctx: CheckContext = {
    sources,
    targetSources,
    targetHtmlSources,
    options,
    archetype: options.archetype,
    artboardCount: effectiveArtboardCount,
    artboardTargets: effectiveArtboardTargets,
    artboardFile: options.artboardFile,
    getHtmlElements: (source) => getHtmlParsed(source).elements,
    getAttrs,
    getScriptSnippets,
    getCssSummary,
    getSharedStylesheetAsts,
    getAllCssVars,
    hasNarrowLayout,
    report: (finding) => {
      findings.push(finding);
    },
  };

  for (const rule of activeRules) {
    const returned = rule.run(ctx);
    if (returned) {
      for (const finding of returned) findings.push(finding);
    }
  }

  return findings;
}
