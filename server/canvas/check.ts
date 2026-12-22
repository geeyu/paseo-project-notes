/**
 * Deterministic checks for a design's pages: the floor a prototype must clear before it is handed
 * over. Each rule maps to something the canvas sandbox or the review quality bar makes mandatory,
 * so every finding is actionable by editing the page. Nothing here judges taste.
 *
 * Backed by `parse5` (WHATWG HTML5 AST) and `css-tree` (W3C CSS AST), so comments and inert text
 * never produce false positives.
 */
import * as csstree from "css-tree";
import { parse, type DefaultTreeAdapterTypes } from "parse5";

export type FindingLevel = "error" | "warn";

export interface Finding {
  file: string;
  line: number;
  rule: string;
  level: FindingLevel;
  message: string;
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

interface CssScanSummary {
  remoteCssLines: number[];
  transitionAllLines: number[];
  outlineNoneLines: number[];
  tinyTextLines: number[];
  hasAnimation: boolean;
  hasReducedMotion: boolean;
  hasFocusVisible: boolean;
  hasNarrowMedia: boolean;
}

function parseCssSafe(css: string, context: "stylesheet" | "declarationList"): csstree.CssNode | null {
  if (!css.trim()) return null;
  try {
    return csstree.parse(css, { context, positions: true });
  } catch {
    return null;
  }
}

function scanCssBlocks(blocks: readonly CssBlock[]): CssScanSummary {
  const summary: CssScanSummary = {
    remoteCssLines: [],
    transitionAllLines: [],
    outlineNoneLines: [],
    tinyTextLines: [],
    hasAnimation: false,
    hasReducedMotion: false,
    hasFocusVisible: false,
    hasNarrowMedia: false,
  };

  for (const block of blocks) {
    const ast = parseCssSafe(block.css, block.context);
    if (!ast) continue;
    const lineOf = (node: csstree.CssNode): number => block.baseLine + ((node.loc?.start.line ?? 1) - 1);

    csstree.walk(ast, (node) => {
      if (node.type === "Atrule") {
        const name = node.name.toLowerCase();
        if (name === "keyframes") {
          summary.hasAnimation = true;
        } else if (name === "media" && node.prelude) {
          const prelude = csstree.generate(node.prelude).toLowerCase();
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
          csstree.walk(node.value, (child) => {
            if (child.type === "Identifier" && child.name.toLowerCase() === "all") usesAll = true;
          });
          if (usesAll) summary.transitionAllLines.push(lineOf(node));
        } else if (prop === "outline") {
          const val = csstree.generate(node.value).trim().toLowerCase();
          if (val === "none" || val === "0" || val === "0px" || /^none\b|^0\b/.test(val)) {
            summary.outlineNoneLines.push(lineOf(node));
          }
        } else if (prop === "font-size") {
          let tiny = false;
          csstree.walk(node.value, (child) => {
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
    csstree.walk(ast, (node) => {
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
  // i18n-ignore
  phoneLayout: "artboard has no fixed height, so the phone viewer's 手机 view reflows it to ~390px wide, but the design has no narrow-screen media query; add responsive CSS (e.g. @media (max-width: 820px): grids stack to one column, sidebars become a top bar, tables scroll inside their card, no horizontal body overflow) or give the artboard a height if it must stay at its designed size",
} as const;

interface AnalyzedSource {
  source: CheckSource;
  cssSummary: CssScanSummary;
  elements: HtmlElement[];
}

function analyzeSource(source: CheckSource): AnalyzedSource {
  if (source.css !== undefined) {
    return {
      source,
      cssSummary: scanCssBlocks([{ css: source.css, baseLine: 1, context: "stylesheet" }]),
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
    cssSummary: scanCssBlocks(cssBlocks),
    elements,
  };
}

/** Checks every page and stylesheet of a design; a clean source yields no findings. */
export function checkPages(sources: readonly CheckSource[]): Finding[] {
  const analyzed = sources.map(analyzeSource);
  // An artboard without a fixed height reflows to the phone viewer's width (~390px); a narrow-screen
  // media query in any page or linked stylesheet of the design is what makes it readable there.
  const hasNarrowLayout = analyzed.some((entry) => entry.cssSummary.hasNarrowMedia);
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
  }

  return findings;
}
