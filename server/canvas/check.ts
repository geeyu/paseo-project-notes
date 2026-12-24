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

export type FindingLevel = "error" | "warn";

export interface Finding {
  file: string;
  line: number;
  rule: string;
  level: FindingLevel;
  message: string;
}

export interface CheckOptions {
  /** Design archetype: enables UI token discipline rules specifically for `ui` prototypes without false positives on `diagram`/`spec`. */
  archetype?: DesignArchetype;
}

/** A page's HTML or an external stylesheet it links. */
export type CheckSource =
  | { file: string; html: string; css?: undefined; reflow?: boolean }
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
  webStorage: "uses localStorage/sessionStorage; a sandboxed artboard has an opaque origin and throws SecurityError — keep state in memory or hand it to the canvas",
  unnamedButton: "icon-only button has no aria-label or title; give it an accessible name",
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

const INTERACTIVE_ROLES = new Set(["button", "link", "tab", "option", "menuitem", "checkbox", "radio", "switch"]);
const TAILWIND_ARBITRARY_RE = /(?:^|\s)([a-z0-9:/!-]+-\[(?!var\(--)[^\]]+\])/gi;

interface AnalyzedSource {
  source: CheckSource;
  cssSummary: CssScanSummary;
  elements: HtmlElement[];
}

function analyzeSource(source: CheckSource): AnalyzedSource {
  if (source.css !== undefined) {
    return {
      source,
      cssSummary: scanCssBlocks([{ css: source.css, baseLine: 1, context: "stylesheet" }], source.file),
      elements: [],
    };
  }
  const doc = parse(source.html, { sourceCodeLocationInfo: true });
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
  return {
    source,
    cssSummary: scanCssBlocks(cssBlocks, source.file),
    elements,
  };
}

/** Checks every page and stylesheet of a design; a clean source yields no findings. */
export function checkPages(sources: readonly CheckSource[], options: CheckOptions = {}): Finding[] {
  const analyzed = sources.map(analyzeSource);
  // An artboard without a fixed height reflows to the phone viewer's width (~390px); a narrow-screen
  // media query in any page or linked stylesheet of the design is what makes it readable there.
  const hasNarrowLayout = analyzed.some((entry) => entry.cssSummary.hasNarrowMedia);
  const allCssVars = new Map<string, CssVarEntry>();
  for (const { source, cssSummary } of analyzed) {
    for (const v of cssSummary.cssVars) {
      allCssVars.set(v.name, { value: v.value, file: source.file, line: v.line });
    }
  }
  const findings: Finding[] = [];

  for (const { source, cssSummary, elements } of analyzed) {
    const push = (line: number, rule: string, level: FindingLevel, message: string) => {
      findings.push({ file: source.file, line, rule, level, message });
    };

    if (source.css === undefined) {
      let hasAnyDcId = false;
      let hasViewportMeta = false;

      for (const element of elements) {
        const tag = element.tagName.toLowerCase();
        const attrs = attrMap(element);

        if (attrs.has("data-dc-id")) hasAnyDcId = true;

        if (tag === "meta" && (attrs.get("name") ?? "").trim().toLowerCase() === "viewport") {
          hasViewportMeta = true;
          const content = attrs.get("content") ?? "";
          if (/user-scalable\s*=\s*(?:no|0)|maximum-scale\s*=\s*1(?:\.0+)?\b/i.test(content)) {
            push(attrLine(element, "content"), "zoom-disabled", "error", MESSAGES.zoomDisabled);
          }
        }

        if ((tag === "div" || tag === "span") && attrs.has("onclick")) {
          const role = (attrs.get("role") ?? "").trim().toLowerCase();
          if (!INTERACTIVE_ROLES.has(role)) {
            push(attrLine(element, "onclick"), "non-semantic-click", "warn", MESSAGES.nonSemanticClick);
          }
        }

        const classAttr = attrs.get("class");
        if (classAttr) {
          TAILWIND_ARBITRARY_RE.lastIndex = 0;
          let m: RegExpExecArray | null;
          while ((m = TAILWIND_ARBITRARY_RE.exec(classAttr)) !== null) {
            push(attrLine(element, "class"), "tailwind-arbitrary", "warn", `${MESSAGES.tailwindArbitrary}: "${m[1]}"`);
          }
        }

        if (NETWORK_RESOURCE_TAGS.has(tag)) {
          for (const key of ["src", "href"]) {
            const val = attrs.get(key);
            if (val !== undefined && REMOTE_URL.test(val.trim())) {
              push(attrLine(element, key), "network-resource", "error", MESSAGES.networkResource);
            }
          }
        }

        if (tag === "script") {
          const textNodes = element.childNodes.filter(isTextNode);
          for (const node of textNodes) {
            const baseLine = node.sourceCodeLocation?.startLine ?? elementLine(element);
            const code = stripJsCommentsPreserveLines(node.value);
            for (const line of findLineOffsets(code, /\b(?:fetch|XMLHttpRequest)\s*\(/, baseLine)) {
              push(line, "network-fetch", "error", MESSAGES.networkFetch);
            }
            for (const line of findLineOffsets(code, /\b(?:localStorage|sessionStorage)\b/, baseLine)) {
              push(line, "web-storage", "error", MESSAGES.webStorage);
            }
          }
        }

        // Inline event handlers (onclick="...", etc.)
        for (const [key, val] of attrs) {
          if (!key.startsWith("on") || key.length <= 2) continue;
          const baseLine = attrLine(element, key);
          const code = stripJsCommentsPreserveLines(val);
          for (const line of findLineOffsets(code, /\b(?:fetch|XMLHttpRequest)\s*\(/, baseLine)) {
            push(line, "network-fetch", "error", MESSAGES.networkFetch);
          }
          for (const line of findLineOffsets(code, /\b(?:localStorage|sessionStorage)\b/, baseLine)) {
            push(line, "web-storage", "error", MESSAGES.webStorage);
          }
        }

        if (tag === "button") {
          if (!attrs.has("aria-label") && !attrs.has("aria-labelledby") && !attrs.has("title")) {
            if (visibleText(element).trim() === "") {
              push(elementLine(element), "unnamed-button", "warn", MESSAGES.unnamedButton);
            }
          }
        }

        if (tag === "img" && !attrs.has("alt")) {
          push(elementLine(element), "image-alt", "warn", MESSAGES.imageAlt);
        }

        if (CONTROL_TAGS.has(tag) && !attrs.has("data-dc-id")) {
          push(elementLine(element), "missing-control-dc-id", "warn", MESSAGES.missingControlDcId);
        }
      }

      if (!hasAnyDcId) {
        push(1, "missing-dc-id", "warn", MESSAGES.missingDcId);
      }

      if (source.reflow === true) {
        if (!hasViewportMeta) {
          push(1, "viewport-meta", "warn", MESSAGES.viewportMeta);
        }
        if (!hasNarrowLayout) {
          push(1, "phone-layout", "error", MESSAGES.phoneLayout);
        }
      }
    }

    for (const line of cssSummary.remoteCssLines) {
      push(line, "network-css", "error", MESSAGES.networkCss);
    }
    for (const line of cssSummary.transitionAllLines) {
      push(line, "transition-all", "warn", MESSAGES.transitionAll);
    }
    if (cssSummary.hasAnimation && !cssSummary.hasReducedMotion) {
      push(1, "reduced-motion", "warn", MESSAGES.reducedMotion);
    }
    if (cssSummary.outlineNoneLines.length > 0 && !cssSummary.hasFocusVisible) {
      for (const line of cssSummary.outlineNoneLines) {
        push(line, "outline-none", "warn", MESSAGES.outlineNone);
      }
    }
    for (const line of cssSummary.tinyTextLines) {
      push(line, "tiny-text", "warn", MESSAGES.tinyText);
    }
    for (const pair of cssSummary.ruleColorPairs) {
      const contrastIssue = auditRuleContrast(pair.fg, pair.bg, allCssVars, source.file, pair.line);
      if (contrastIssue) findings.push(contrastIssue);
    }
    if (options.archetype === "ui") {
      for (const item of cssSummary.hardcodedColorLines) {
        push(item.line, "hardcoded-color", "warn", `${MESSAGES.hardcodedColor} (${item.prop}: ${item.value})`);
      }
    }
  }

  for (const tokenFinding of auditSemanticTokens(allCssVars)) {
    findings.push(tokenFinding);
  }

  return findings;
}
