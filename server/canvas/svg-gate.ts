/**
 * Deterministic SVG geometry quality gate for Design Canvas.
 *
 * Operates directly on parse5 HTML5/SVG AST elements, css-tree AST stylesheets,
 * `transformation-matrix` 2D affine transforms, and `svg-pathdata` path commands:
 * - Full 6-parameter 2D affine transform stack (translate/scale/rotate/matrix/skewX/skewY)
 * - Direct css-tree AST selector & declaration extraction (zero stringify-then-regex round-trips)
 * - Heuristic <text>/<tspan> cursor line-box model (Unicode code-point ranges for CJK)
 * - Standards-compliant SVG <path> parsing & curve sampling (M/L/H/V/C/S/Q/T/A/Z)
 * - 6-layer semantic <rect> classification & Liang-Barsky intersection checks
 *
 * All diagnostics are strictly English ASCII (no CJK literals) to stay i18n-audit clean.
 */
import type * as csstree from "css-tree";
import { parse as parseCssColor } from "culori";
import type { DefaultTreeAdapterTypes } from "parse5";
import { SVGPathData, SVGPathDataParser, type SVGCommand } from "svg-pathdata";
// @ts-expect-error transformation-matrix's root .d.ts declares ambient subpaths (`transformation-matrix/applyToPoint`) that fail Paseo's plugin bundler.
import * as rawTransformationMatrix from "transformation-matrix/build-commonjs/index.js";
import { parseCss, type CssNode } from "./css-ast";

interface Matrix {
  a: number;
  b: number;
  c: number;
  d: number;
  e: number;
  f: number;
}

interface TransformationMatrixModule {
  applyToPoint(matrix: Matrix, point: { x: number; y: number }): { x: number; y: number };
  compose(...matrices: Array<Matrix | Matrix[]>): Matrix;
  fromDefinition(definitionOrArray: unknown): Matrix[];
  fromString(str: string): Matrix;
  fromTransformAttribute(transformString: string): unknown[];
  identity(): Matrix;
  rotateDEG(angle: number, cx?: number, cy?: number): Matrix;
  scale(sx: number, sy?: number): Matrix;
  skew(ax: number, ay: number): Matrix;
  translate(tx: number, ty?: number): Matrix;
}

const tmMod = ((rawTransformationMatrix as { default?: TransformationMatrixModule }).default ??
  rawTransformationMatrix) as TransformationMatrixModule;
const {
  applyToPoint,
  compose,
  fromDefinition,
  fromString: fromMatrixString,
  fromTransformAttribute,
  identity: identityMatrix,
  rotateDEG,
  scale: scaleMatrix,
  skew: skewMatrix,
  translate: translateMatrix,
} = tmMod;

export type SvgRule =
  | "svg-missing-viewbox"
  | "svg-tiny-text"
  | "svg-text-overflow"
  | "svg-connector-crosses-text"
  | "svg-connector-crosses-box"
  | "svg-label-overlap";

export interface SvgGateFinding {
  file: string;
  line: number;
  rule: SvgRule;
  level: "error" | "warn";
  category: "svg";
  message: string;
  hint: string;
}

export interface SvgAuditOptions {
  /** Resolved CSS custom properties from `:root` / stylesheets (e.g. `--color-text -> #111`). */
  cssVars?: ReadonlyMap<string, { value: string }>;
}

type HtmlNode = DefaultTreeAdapterTypes.Node;
type HtmlElement = DefaultTreeAdapterTypes.Element;
type HtmlTextNode = DefaultTreeAdapterTypes.TextNode;
type HtmlParentNode = DefaultTreeAdapterTypes.ParentNode;

type Matrix2D = readonly [number, number, number, number, number, number];

interface Point {
  x: number;
  y: number;
}

interface AABB {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

type RectRole =
  | "CanvasBackdrop"
  | "TinyDecorative"
  | "TextPillBg"
  | "CardHeaderStrip"
  | "GroupContainer"
  | "NodeCard";

interface SvgStyleState {
  fontSize: number;
  fontWeight: number;
  fontFamily: string;
  textAnchor: "start" | "middle" | "end";
  dominantBaseline: string;
  letterSpacing: number;
  fill: string;
  fillOpacity: number;
  stroke: string;
  strokeWidth: number;
  strokeOpacity: number;
  strokeDasharray: string;
  opacity: number;
  display: string;
  visibility: string;
}

interface ParsedSelectorPart {
  tag?: string;
  id?: string;
  classes: string[];
  attrs: Array<{ name: string; value?: string }>;
}

interface ParsedSelectorChain {
  /** Parts ordered from leftmost ancestor to rightmost subject. */
  parts: ParsedSelectorPart[];
  /** Combinators between parts[i] and parts[i+1]: " " (descendant) or ">" (child). */
  combinators: Array<" " | ">">;
  specificity: number;
  order: number;
  declarations: Map<string, string>;
}

interface ParsedRect {
  id: number;
  box: AABB;
  w: number;
  h: number;
  rx: number;
  ry: number;
  fill: string;
  effFillOpacity: number;
  stroke: string;
  effStrokeOpacity: number;
  strokeWidth: number;
  hasDashedStroke: boolean;
  hasVisibleFill: boolean;
  hasOpaqueFill: boolean;
  paintOrder: number;
  line: number;
  role: RectRole;
  parentCardId: number | null;
}

interface ParsedTextLine {
  id: number;
  textElementId: number;
  text: string;
  box: AABB;
  w: number;
  h: number;
  anchorPoint: Point;
  fontSize: number;
  effectiveFontSize: number;
  hasTextLength: boolean;
  paintOrder: number;
  line: number;
  ownerRectId: number | null;
  ownerNodeCardId: number | null;
}

interface ConnectorSegment {
  p0: Point;
  p1: Point;
  len: number;
  cumStart: number;
}

interface ParsedConnector {
  id: number;
  segments: ConnectorSegment[];
  startPoint: Point;
  endPoint: Point;
  totalLength: number;
  effStrokeOpacity: number;
  hasMarker: boolean;
  isDashed: boolean;
  paintOrder: number;
  line: number;
}

interface ViewBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

const MAX_FINDINGS_PER_RULE_PER_SVG = 6;

const SKIP_SUBTREE_TAGS = new Set([
  "defs",
  "clippath",
  "mask",
  "pattern",
  "marker",
  "symbol",
  "lineargradient",
  "radialgradient",
  "filter",
  "title",
  "desc",
  "metadata",
  "script",
  "style",
]);

const SKIP_ANCESTOR_TAGS = new Set(["button", "a"]);

const _ID = identityMatrix();
const IDENTITY_MATRIX: Matrix2D = [_ID.a, _ID.b, _ID.c, _ID.d, _ID.e, _ID.f];

const DEFAULT_STYLE: SvgStyleState = {
  fontSize: 16,
  fontWeight: 400,
  fontFamily: "sans-serif",
  textAnchor: "start",
  dominantBaseline: "auto",
  letterSpacing: 0,
  fill: "#000000",
  fillOpacity: 1,
  stroke: "none",
  strokeWidth: 1,
  strokeOpacity: 1,
  strokeDasharray: "none",
  opacity: 1,
  display: "inline",
  visibility: "visible",
};

const SVG_RELEVANT_PROPS = new Set([
  "font",
  "font-size",
  "font-weight",
  "font-family",
  "text-anchor",
  "dominant-baseline",
  "letter-spacing",
  "fill",
  "fill-opacity",
  "stroke",
  "stroke-width",
  "stroke-opacity",
  "stroke-dasharray",
  "opacity",
  "display",
  "visibility",
  "transform",
]);

// ---- AST helpers -------------------------------------------------------------------------

function isElement(node: HtmlNode): node is HtmlElement {
  return "tagName" in node;
}

function isTextNode(node: HtmlNode): node is HtmlTextNode {
  return node.nodeName === "#text";
}

function hasChildNodes(node: HtmlNode): node is HtmlParentNode {
  return "childNodes" in node && Array.isArray(node.childNodes);
}

function elementLine(element: HtmlElement): number {
  const loc = element.sourceCodeLocation;
  return loc?.startTag?.startLine ?? loc?.startLine ?? 1;
}

function getAttrMap(element: HtmlElement): Map<string, string> {
  const out = new Map<string, string>();
  for (const attr of element.attrs) {
    const key = attr.prefix ? `${attr.prefix}:${attr.name}` : attr.name;
    out.set(key.toLowerCase(), attr.value);
  }
  return out;
}

function hasTextDescendant(element: HtmlElement): boolean {
  if (!hasChildNodes(element)) return false;
  for (const child of element.childNodes) {
    if (!isElement(child)) continue;
    const tag = child.tagName.toLowerCase();
    if (SKIP_SUBTREE_TAGS.has(tag)) continue;
    if (tag === "text") return true;
    if (hasTextDescendant(child)) return true;
  }
  return false;
}

function hasButtonOrLinkAncestor(element: HtmlElement): boolean {
  let parent = element.parentNode;
  while (parent && isElement(parent)) {
    const tag = parent.tagName.toLowerCase();
    if (SKIP_ANCESTOR_TAGS.has(tag)) return true;
    parent = parent.parentNode;
  }
  return false;
}

function hasSvgAncestor(element: HtmlElement): boolean {
  let parent = element.parentNode;
  while (parent && isElement(parent)) {
    if (parent.tagName.toLowerCase() === "svg") return true;
    parent = parent.parentNode;
  }
  return false;
}

// ---- 2D Affine Matrix math (backed by transformation-matrix) -----------------------------

function toTmMatrix(m: Matrix2D): Matrix {
  return { a: m[0], b: m[1], c: m[2], d: m[3], e: m[4], f: m[5] };
}

function fromTmMatrix(m: Matrix): Matrix2D {
  return [m.a, m.b, m.c, m.d, m.e, m.f];
}

function mulMatrix(m1: Matrix2D, m2: Matrix2D): Matrix2D {
  return fromTmMatrix(compose(toTmMatrix(m1), toTmMatrix(m2)));
}

function applyPoint(m: Matrix2D, x: number, y: number): Point {
  return applyToPoint(toTmMatrix(m), { x, y });
}

function transformBox(m: Matrix2D, box: AABB): AABB {
  const p1 = applyPoint(m, box.x1, box.y1);
  const p2 = applyPoint(m, box.x2, box.y1);
  const p3 = applyPoint(m, box.x2, box.y2);
  const p4 = applyPoint(m, box.x1, box.y2);
  return {
    x1: Math.min(p1.x, p2.x, p3.x, p4.x),
    y1: Math.min(p1.y, p2.y, p3.y, p4.y),
    x2: Math.max(p1.x, p2.x, p3.x, p4.x),
    y2: Math.max(p1.y, p2.y, p3.y, p4.y),
  };
}

function matrixYScale(m: Matrix2D): number {
  const s = Math.hypot(m[2], m[3]);
  return Number.isFinite(s) && s > 0 ? s : 1;
}

function parseTransformNumbers(raw: string): number[] {
  const out: number[] = [];
  const re = /[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/g;
  for (let m = re.exec(raw); m !== null; m = re.exec(raw)) {
    const n = Number(m[0]);
    if (Number.isFinite(n)) out.push(n);
  }
  return out;
}

/** Parses an SVG or CSS `transform` attribute/declaration into a 6-parameter 2D affine matrix via `transformation-matrix`. */
export function parseTransform(raw: string | undefined): Matrix2D {
  const trimmed = raw?.trim() ?? "";
  if (!trimmed || trimmed.toLowerCase() === "none") return IDENTITY_MATRIX;

  // Fast path: standard SVG transform attribute grammar (supports translate/scale/rotate(a,cx,cy)/skewX/skewY/matrix).
  try {
    const defs = fromTransformAttribute(trimmed);
    if (defs.length > 0) {
      const matrices = fromDefinition(defs);
      if (matrices.length > 0) {
        return fromTmMatrix(compose(matrices));
      }
    }
  } catch {
    // Fall through to CSS transform functions (translateX/Y, scaleX/Y, px/deg units) or malformed input recovery.
  }

  const matrices: Matrix[] = [];
  const cmdRe = /([a-zA-Z]+)\s*\(([^)]*)\)/g;
  for (let m = cmdRe.exec(trimmed); m !== null; m = cmdRe.exec(trimmed)) {
    const name = m[1]!.toLowerCase();
    const args = parseTransformNumbers(m[2]!);
    if (name === "translate" && args.length >= 1) {
      matrices.push(translateMatrix(args[0]!, args[1] ?? 0));
    } else if (name === "translatex" && args.length >= 1) {
      matrices.push(translateMatrix(args[0]!, 0));
    } else if (name === "translatey" && args.length >= 1) {
      matrices.push(translateMatrix(0, args[0]!));
    } else if (name === "scale" && args.length >= 1) {
      matrices.push(scaleMatrix(args[0]!, args[1] ?? args[0]!));
    } else if (name === "scalex" && args.length >= 1) {
      matrices.push(scaleMatrix(args[0]!, 1));
    } else if (name === "scaley" && args.length >= 1) {
      matrices.push(scaleMatrix(1, args[0]!));
    } else if (name === "rotate" && args.length >= 1) {
      matrices.push(
        args.length >= 3
          ? rotateDEG(args[0]!, args[1]!, args[2]!)
          : rotateDEG(args[0]!),
      );
    } else if (name === "skewx" && args.length >= 1) {
      matrices.push(skewMatrix((args[0]! * Math.PI) / 180, 0));
    } else if (name === "skewy" && args.length >= 1) {
      matrices.push(skewMatrix(0, (args[0]! * Math.PI) / 180));
    } else if (name === "matrix" && args.length >= 6) {
      try {
        matrices.push(fromMatrixString(`matrix(${args.slice(0, 6).join(",")})`));
      } catch {
        matrices.push({ a: args[0]!, b: args[1]!, c: args[2]!, d: args[3]!, e: args[4]!, f: args[5]! });
      }
    }
  }
  return matrices.length > 0 ? fromTmMatrix(compose(matrices)) : IDENTITY_MATRIX;
}

// ---- Direct css-tree AST selector & declaration extraction -------------------------------

const INTERACTIVE_PSEUDO_CLASSES = new Set([
  "hover",
  "active",
  "focus",
  "focus-visible",
  "focus-within",
  "visited",
  "target",
  "checked",
]);

function resolveVar(raw: string, vars: ReadonlyMap<string, string>, depth = 0): string {
  const trimmed = raw.trim();
  if (depth > 6 || !trimmed.includes("var(")) return trimmed;
  return trimmed.replace(/var\(\s*(--[a-zA-Z0-9_-]+)(?:\s*,\s*([^)]+))?\s*\)/g, (_full, name: string, fallback?: string) => {
    const found = vars.get(name);
    if (found !== undefined) return resolveVar(found, vars, depth + 1);
    if (fallback !== undefined) return resolveVar(fallback, vars, depth + 1);
    return _full;
  });
}

/** Extracts a normalized CSS value string directly from a `css-tree` AST `Value` or `Raw` node. */
function extractCssValueText(node: CssNode): string {
  switch (node.type) {
    case "Raw":
      return node.value;
    case "Value": {
      let out = "";
      node.children.forEach((child) => {
        out += extractCssValueText(child);
      });
      return out;
    }
    case "Dimension":
      return `${node.value}${node.unit}`;
    case "Percentage":
      return `${node.value}%`;
    case "Number":
      return node.value;
    case "Hash":
      return `#${node.value}`;
    case "Identifier":
      return node.name;
    case "String":
      return JSON.stringify(node.value);
    case "Url":
      return `url(${node.value})`;
    case "Operator":
      return node.value;
    case "WhiteSpace":
      return " ";
    case "Function": {
      let args = "";
      node.children.forEach((child) => {
        args += extractCssValueText(child);
      });
      return `${node.name}(${args})`;
    }
    case "Parentheses": {
      let inner = "";
      node.children.forEach((child) => {
        inner += extractCssValueText(child);
      });
      return `(${inner})`;
    }
    case "Brackets": {
      let inner = "";
      node.children.forEach((child) => {
        inner += extractCssValueText(child);
      });
      return `[${inner}]`;
    }
    default:
      return "";
  }
}

/** Checks directly from a `css-tree` `SelectorList` AST whether a rule targets `:root`, `[data-theme]`, or `svg`. */
function isVarHostSelectorList(prelude: csstree.SelectorList): boolean {
  let found = false;
  prelude.children.forEach((sel) => {
    if (found || sel.type !== "Selector") return;
    sel.children.forEach((part) => {
      if (found) return;
      if (part.type === "PseudoClassSelector" && part.name.toLowerCase() === "root") {
        found = true;
      } else if (part.type === "AttributeSelector" && part.name.name.toLowerCase().startsWith("data-theme")) {
        found = true;
      } else if (part.type === "TypeSelector" && part.name.toLowerCase() === "svg") {
        found = true;
      }
    });
  });
  return found;
}

/** Converts a `css-tree` `SelectorList` AST directly into matcher chains without re-serializing or regexes. */
function parseSelectorListAst(
  prelude: csstree.SelectorList,
  declarations: Map<string, string>,
  orderBase: number,
): ParsedSelectorChain[] {
  const chains: ParsedSelectorChain[] = [];
  let idx = 0;

  prelude.children.forEach((selNode) => {
    const selIndex = idx;
    idx += 1;
    if (selNode.type !== "Selector") return;

    const parts: ParsedSelectorPart[] = [];
    const combinators: Array<" " | ">"> = [];
    let currentPart: ParsedSelectorPart | null = null;
    let pendingComb: " " | ">" | null = null;
    let valid = true;

    const ensurePart = (): ParsedSelectorPart => {
      if (!currentPart) {
        currentPart = { classes: [], attrs: [] };
        if (parts.length > 0) combinators.push(pendingComb ?? " ");
        pendingComb = null;
        parts.push(currentPart);
      }
      return currentPart;
    };

    selNode.children.forEach((child) => {
      if (!valid) return;
      if (child.type === "Combinator") {
        const comb = child.name.trim();
        if (comb === "+" || comb === "~") {
          valid = false;
          return;
        }
        currentPart = null;
        pendingComb = comb === ">" ? ">" : " ";
      } else if (child.type === "WhiteSpace") {
        if (currentPart) {
          currentPart = null;
          pendingComb ??= " ";
        }
      } else if (child.type === "TypeSelector") {
        const part = ensurePart();
        const tag = child.name.trim().toLowerCase();
        if (tag && tag !== "*") {
          // Strip optional XML namespace prefix (e.g. `svg|text`).
          const pipe = tag.lastIndexOf("|");
          const localTag = pipe >= 0 ? tag.slice(pipe + 1) : tag;
          if (localTag && localTag !== "*") part.tag = localTag;
        }
      } else if (child.type === "IdSelector") {
        ensurePart().id = child.name;
      } else if (child.type === "ClassSelector") {
        ensurePart().classes.push(child.name);
      } else if (child.type === "AttributeSelector") {
        const attrName = child.name.name.toLowerCase();
        let attrVal: string | undefined;
        if (child.value) {
          attrVal = child.value.type === "String" ? child.value.value : child.value.name;
        }
        ensurePart().attrs.push({ name: attrName, ...(attrVal !== undefined ? { value: attrVal } : {}) });
      } else if (child.type === "PseudoClassSelector") {
        if (INTERACTIVE_PSEUDO_CLASSES.has(child.name.toLowerCase())) {
          valid = false;
        }
      } else if (child.type === "PseudoElementSelector") {
        // Ignore harmless structural pseudo-elements.
      } else {
        valid = false;
      }
    });

    if (!valid || parts.length === 0) return;

    let specificity = 0;
    for (const part of parts) {
      if (part.id) specificity += 10_000;
      specificity += (part.classes.length + part.attrs.length) * 100;
      if (part.tag) specificity += 1;
    }
    chains.push({
      parts,
      combinators,
      specificity,
      order: orderBase + selIndex * 0.001,
      declarations,
    });
  });

  return chains;
}

function extractCssRules(
  cssAsts: readonly CssNode[],
  initialVars?: ReadonlyMap<string, { value: string }>,
): { rules: ParsedSelectorChain[]; vars: Map<string, string> } {
  const vars = new Map<string, string>();
  if (initialVars) {
    for (const [k, v] of initialVars) vars.set(k, v.value);
  }
  const rules: ParsedSelectorChain[] = [];
  let order = 0;

  for (const ast of cssAsts) {
    if (ast.type !== "StyleSheet") continue;
    ast.children.forEach((node) => {
      // Skip @media / @keyframes so narrow-screen or motion overrides do not distort base SVG geometry.
      if (node.type !== "Rule" || !node.prelude) return;
      let selectorList: csstree.SelectorList | null = null;
      if (node.prelude.type === "SelectorList") {
        selectorList = node.prelude;
      } else if (node.prelude.type === "Raw") {
        try {
          const reparsed = parseCss(node.prelude.value, { context: "selectorList" });
          if (reparsed.type === "SelectorList") selectorList = reparsed;
        } catch {
          return;
        }
      }
      if (!selectorList) return;

      const decls = new Map<string, string>();
      const isVarHost = isVarHostSelectorList(selectorList);
      node.block.children.forEach((child) => {
        if (child.type !== "Declaration") return;
        const prop = child.property.toLowerCase();
        const val = extractCssValueText(child.value).trim();
        if (prop.startsWith("--") && isVarHost) {
          vars.set(child.property, val);
          return;
        }
        if (SVG_RELEVANT_PROPS.has(prop)) decls.set(prop, val);
      });
      if (decls.size > 0) {
        order += 1;
        rules.push(...parseSelectorListAst(selectorList, decls, order));
      }
    });
  }
  return { rules, vars };
}

function matchesPart(element: HtmlElement, attrs: ReadonlyMap<string, string>, part: ParsedSelectorPart): boolean {
  if (part.tag && element.tagName.toLowerCase() !== part.tag) return false;
  if (part.id && attrs.get("id") !== part.id) return false;
  if (part.classes.length > 0) {
    const classSet = new Set((attrs.get("class") ?? "").split(/\s+/).filter(Boolean));
    for (const cls of part.classes) {
      if (!classSet.has(cls)) return false;
    }
  }
  for (const attr of part.attrs) {
    const val = attrs.get(attr.name);
    if (val === undefined) return false;
    if (attr.value !== undefined && val !== attr.value) return false;
  }
  return true;
}

interface AncestorFrame {
  element: HtmlElement;
  attrs: Map<string, string>;
}

function matchesChain(chain: ParsedSelectorChain, stack: readonly AncestorFrame[]): boolean {
  if (stack.length === 0) return false;
  const lastPartIdx = chain.parts.length - 1;
  const subject = stack[stack.length - 1]!;
  if (!matchesPart(subject.element, subject.attrs, chain.parts[lastPartIdx]!)) return false;

  let stackIdx = stack.length - 2;
  for (let partIdx = lastPartIdx - 1; partIdx >= 0; partIdx -= 1) {
    const comb = chain.combinators[partIdx]!;
    const part = chain.parts[partIdx]!;
    if (comb === ">") {
      if (stackIdx < 0) return false;
      const parent = stack[stackIdx]!;
      if (!matchesPart(parent.element, parent.attrs, part)) return false;
      stackIdx -= 1;
    } else {
      let matched = false;
      while (stackIdx >= 0) {
        const candidate = stack[stackIdx]!;
        stackIdx -= 1;
        if (matchesPart(candidate.element, candidate.attrs, part)) {
          matched = true;
          break;
        }
      }
      if (!matched) return false;
    }
  }
  return true;
}

function parseInlineStyle(styleRaw: string | undefined): Map<string, string> {
  const out = new Map<string, string>();
  if (!styleRaw || !styleRaw.trim()) return out;
  try {
    const ast = parseCss(styleRaw, { context: "declarationList" });
    if (ast.type === "DeclarationList") {
      ast.children.forEach((child) => {
        if (child.type !== "Declaration") return;
        const prop = child.property.toLowerCase();
        if (!SVG_RELEVANT_PROPS.has(prop)) return;
        const val = extractCssValueText(child.value).trim();
        if (val) out.set(prop, val);
      });
    }
  } catch {
    // Ignore malformed inline style attributes without throwing.
  }
  return out;
}

function parseLengthPx(raw: string | undefined, refFontSize: number): number | null {
  if (!raw) return null;
  const s = raw.trim().toLowerCase();
  if (!s || s === "normal" || s === "auto") return null;
  const m = /^([+-]?(?:\d+\.?\d*|\.\d+))(px|pt|em|rem|%)?$/.exec(s);
  if (!m) return null;
  const n = Number(m[1]);
  if (!Number.isFinite(n)) return null;
  const unit = m[2] ?? "px";
  if (unit === "px") return n;
  if (unit === "pt") return (n * 4) / 3;
  if (unit === "em") return n * refFontSize;
  if (unit === "rem") return n * 16;
  if (unit === "%") return (n / 100) * refFontSize;
  return n;
}

function parseFirstNumber(raw: string | undefined, fallback = 0): number {
  if (!raw) return fallback;
  const m = /[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/.exec(raw);
  if (!m) return fallback;
  const n = Number(m[0]);
  return Number.isFinite(n) ? n : fallback;
}

function parseSvgAbsoluteLength(raw: string | undefined): number | null {
  if (!raw) return null;
  const s = raw.trim().toLowerCase();
  if (!s || s === "normal" || s === "auto" || s.endsWith("%")) return null;
  const m = /^([+-]?(?:\d+\.?\d*|\.\d+))(px|pt|em|rem)?$/.exec(s);
  if (!m) return null;
  const n = Number(m[1]);
  if (!Number.isFinite(n)) return null;
  const unit = m[2] ?? "px";
  if (unit === "px") return n;
  if (unit === "pt") return (n * 4) / 3;
  if (unit === "em" || unit === "rem") return n * 16;
  return n;
}

/**
 * Parses an SVG coordinate or dimension attribute (`x`, `y`, `width`, `height`, `x1`, `y1`, `cx`, `cy`, `r`, `rx`, `ry`).
 * When the value ends with `%` and `viewBoxSpan > 0`, resolves `(pct / 100) * viewBoxSpan` instead of dropping `%`.
 */
export function parseSvgCoord(
  raw: string | undefined,
  viewBoxSpan: number | undefined,
  fallback = 0,
): number {
  if (!raw) return fallback;
  const s = raw.trim();
  if (!s) return fallback;
  const pctMatch = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)%$/.exec(s);
  if (pctMatch) {
    const pct = Number(pctMatch[1]);
    if (!Number.isFinite(pct)) return fallback;
    if (viewBoxSpan !== undefined && viewBoxSpan > 0) {
      return (pct / 100) * viewBoxSpan;
    }
    return fallback;
  }
  const abs = parseSvgAbsoluteLength(s);
  if (abs !== null) return abs;
  return parseFirstNumber(s, fallback);
}

function parseFirstLength(raw: string | undefined, refFontSize: number, viewBoxSpan?: number): number | null {
  if (!raw) return null;
  const first = raw.trim().split(/[\s,]+/, 1)[0];
  if (!first) return null;
  if (first.endsWith("%") && viewBoxSpan !== undefined && viewBoxSpan > 0) {
    const pct = Number(first.slice(0, -1));
    return Number.isFinite(pct) ? (pct / 100) * viewBoxSpan : null;
  }
  return parseLengthPx(first, refFontSize);
}

function parseColorAlpha(raw: string | undefined): number {
  if (!raw) return 1;
  const s = raw.trim();
  const lower = s.toLowerCase();
  if (!lower || lower === "none" || lower === "transparent") return 0;
  if (lower.startsWith("url(")) return 1;
  const parsed = parseCssColor(s);
  if (!parsed) return 1;
  if (parsed.alpha === undefined) return 1;
  return Number.isFinite(parsed.alpha) ? Math.max(0, Math.min(1, parsed.alpha)) : 1;
}

function parseFontWeight(raw: string | undefined, inherited: number): number {
  if (!raw) return inherited;
  const s = raw.trim().toLowerCase();
  if (s === "bold" || s === "bolder") return 700;
  if (s === "normal") return 400;
  if (s === "lighter") return 300;
  const n = Number(s);
  return Number.isFinite(n) && n > 0 ? n : inherited;
}

function computeStyle(
  parent: SvgStyleState,
  attrs: ReadonlyMap<string, string>,
  stack: readonly AncestorFrame[],
  rules: readonly ParsedSelectorChain[],
  vars: ReadonlyMap<string, string>,
): { style: SvgStyleState; cssTransform: string | undefined } {
  // SVG cascade order: presentation attrs < matched CSS rules (specificity/order) < inline style.
  const merged = new Map<string, string>();
  for (const prop of SVG_RELEVANT_PROPS) {
    if (prop === "transform") continue;
    const attrVal = attrs.get(prop);
    if (attrVal !== undefined) merged.set(prop, attrVal);
  }

  const matched: ParsedSelectorChain[] = [];
  for (const rule of rules) {
    if (matchesChain(rule, stack)) matched.push(rule);
  }
  matched.sort((a, b) => a.specificity - b.specificity || a.order - b.order);
  for (const rule of matched) {
    for (const [prop, val] of rule.declarations) merged.set(prop, val);
  }

  const inline = parseInlineStyle(attrs.get("style"));
  for (const [prop, val] of inline) merged.set(prop, val);

  const get = (prop: string): string | undefined => {
    const raw = merged.get(prop);
    return raw !== undefined ? resolveVar(raw, vars) : undefined;
  };

  // Support CSS `font` shorthand (e.g. `600 12px/1.4 monospace`) when explicit properties are absent.
  let shorthandSize: number | null = null;
  let shorthandWeight: number | null = null;
  let shorthandFamily: string | null = null;
  const fontShorthand = get("font");
  if (fontShorthand) {
    const sizeMatch = /(\d+(?:\.\d+)?)(px|pt|em|rem|%)(?:\s*\/\s*[^\s]+)?\s+(.+)$/i.exec(fontShorthand);
    if (sizeMatch) {
      shorthandSize = parseLengthPx(`${sizeMatch[1]}${sizeMatch[2]}`, parent.fontSize);
      shorthandFamily = sizeMatch[3]!.trim();
      const prefix = fontShorthand.slice(0, sizeMatch.index).trim().toLowerCase();
      const weightMatch = /\b(bold|bolder|lighter|[1-9]00)\b/.exec(prefix);
      if (weightMatch) shorthandWeight = parseFontWeight(weightMatch[1], parent.fontWeight);
    }
  }

  const fontSizeRaw = get("font-size");
  const fontSize = (fontSizeRaw ? parseLengthPx(fontSizeRaw, parent.fontSize) : null) ?? shorthandSize ?? parent.fontSize;

  const anchorRaw = get("text-anchor")?.trim().toLowerCase();
  const textAnchor: "start" | "middle" | "end" =
    anchorRaw === "middle" || anchorRaw === "end" || anchorRaw === "start" ? anchorRaw : parent.textAnchor;

  const dominantBaseline = get("dominant-baseline")?.trim().toLowerCase() || parent.dominantBaseline;
  const fontWeight = get("font-weight") ? parseFontWeight(get("font-weight"), parent.fontWeight) : (shorthandWeight ?? parent.fontWeight);
  const fontFamily = get("font-family")?.trim() || shorthandFamily || parent.fontFamily;
  const letterSpacingRaw = get("letter-spacing");
  const letterSpacing =
    letterSpacingRaw !== undefined ? (parseLengthPx(letterSpacingRaw, fontSize) ?? 0) : parent.letterSpacing;

  const fill = get("fill")?.trim() || parent.fill;
  const fillOpacityRaw = get("fill-opacity");
  const fillOpacity = fillOpacityRaw !== undefined ? clamp01(Number(fillOpacityRaw), parent.fillOpacity) : parent.fillOpacity;

  const stroke = get("stroke")?.trim() || parent.stroke;
  const strokeWidthRaw = get("stroke-width");
  const strokeWidth = strokeWidthRaw !== undefined ? (parseLengthPx(strokeWidthRaw, fontSize) ?? parent.strokeWidth) : parent.strokeWidth;
  const strokeOpacityRaw = get("stroke-opacity");
  const strokeOpacity = strokeOpacityRaw !== undefined ? clamp01(Number(strokeOpacityRaw), parent.strokeOpacity) : parent.strokeOpacity;
  const strokeDasharray = get("stroke-dasharray")?.trim() || parent.strokeDasharray;

  // Element opacity multiplies down the tree.
  const ownOpacityRaw = get("opacity");
  const ownOpacity = ownOpacityRaw !== undefined ? clamp01(Number(ownOpacityRaw), 1) : 1;
  const opacity = parent.opacity * ownOpacity;

  const display = get("display")?.trim().toLowerCase() ?? "inline";
  const visibility = get("visibility")?.trim().toLowerCase() ?? parent.visibility;

  return {
    style: {
      fontSize,
      fontWeight,
      fontFamily,
      textAnchor,
      dominantBaseline,
      letterSpacing,
      fill,
      fillOpacity,
      stroke,
      strokeWidth,
      strokeOpacity,
      strokeDasharray,
      opacity,
      display,
      visibility,
    },
    cssTransform: get("transform"),
  };
}

function clamp01(n: number, fallback: number): number {
  if (!Number.isFinite(n)) return fallback;
  return Math.max(0, Math.min(1, n));
}

// ---- Text / Tspan heuristic cursor line-box model ----------------------------------------

const MONO_FONT_RE = /\b(?:mono|monospace|consolas|menlo|courier|fira\s*code|jetbrains|sf\s*mono|source\s*code|roboto\s*mono|ibm\s*plex\s*mono)\b/i;
const WIDE_LATIN_CHARS = new Set(["W", "M", "w", "m", "@", "%", "&", "#", "O", "Q", "G", "D", "H", "N", "U"]);
const NARROW_CHARS = new Set([
  "i", "l", "I", "j", "t", "f", "r", "1", ".", ",", ":", ";", "!", "|", "'", "\"", "(", ")", "[", "]", "/", "\\", "-", " ",
]);

/** Pure numeric Unicode range check for CJK / fullwidth / emoji glyphs (zero CJK literals). */
function isCjkOrFullwidthCodePoint(cp: number): boolean {
  return (
    (cp >= 0x2e80 && cp <= 0x2fdf) ||
    (cp >= 0x3000 && cp <= 0x30ff) ||
    (cp >= 0x3100 && cp <= 0x31ff) ||
    (cp >= 0x3400 && cp <= 0x4dbf) ||
    (cp >= 0x4e00 && cp <= 0x9fff) ||
    (cp >= 0xac00 && cp <= 0xd7af) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xff00 && cp <= 0xffef) ||
    cp >= 0x1f300
  );
}

/** Estimates rendered glyph advance width in `em` units. */
export function estimateTextWidthPx(
  text: string,
  fontSize: number,
  fontFamily: string,
  letterSpacing = 0,
): number {
  if (!text) return 0;
  const isMono = MONO_FONT_RE.test(fontFamily);
  let totalEm = 0;
  let glyphCount = 0;
  for (const ch of text) {
    glyphCount += 1;
    const cp = ch.codePointAt(0) ?? 0;
    if (isCjkOrFullwidthCodePoint(cp)) {
      totalEm += 1.0;
    } else if (isMono) {
      totalEm += 0.6;
    } else if (WIDE_LATIN_CHARS.has(ch)) {
      totalEm += 0.78;
    } else if (NARROW_CHARS.has(ch)) {
      totalEm += 0.32;
    } else {
      totalEm += 0.56;
    }
  }
  const tracking = glyphCount > 1 ? (glyphCount - 1) * letterSpacing : 0;
  return Math.max(0, totalEm * fontSize + tracking);
}

function verticalBounds(y: number, fontSize: number, dominantBaseline: string): { y1: number; y2: number } {
  switch (dominantBaseline) {
    case "middle":
    case "central":
      return { y1: y - 0.5 * fontSize, y2: y + 0.5 * fontSize };
    case "hanging":
    case "text-before-edge":
    case "text-top":
      return { y1: y, y2: y + fontSize };
    case "ideographic":
    case "text-after-edge":
    case "text-bottom":
      return { y1: y - fontSize, y2: y };
    default:
      return { y1: y - 0.8 * fontSize, y2: y + 0.22 * fontSize };
  }
}

interface TextLineDraft {
  text: string;
  anchorX: number;
  cursorY: number;
  width: number;
  maxFontSize: number;
  textAnchor: "start" | "middle" | "end";
  dominantBaseline: string;
  hasTextLength: boolean;
  explicitTextLength: number | null;
  line: number;
}

function collectTextLines(
  textEl: HtmlElement,
  textAttrs: ReadonlyMap<string, string>,
  textStyle: SvgStyleState,
  matrix: Matrix2D,
  stack: AncestorFrame[],
  rules: readonly ParsedSelectorChain[],
  vars: ReadonlyMap<string, string>,
  textElementId: number,
  paintOrder: number,
  nextLineId: () => number,
  refW?: number,
  refH?: number,
): ParsedTextLine[] {
  const baseX = parseFirstLength(textAttrs.get("x"), textStyle.fontSize, refW) ?? 0;
  const baseY = parseFirstLength(textAttrs.get("y"), textStyle.fontSize, refH) ?? 0;
  const baseDx = parseFirstLength(textAttrs.get("dx"), textStyle.fontSize, refW) ?? 0;
  const baseDy = parseFirstLength(textAttrs.get("dy"), textStyle.fontSize, refH) ?? 0;
  const rootHasTextLength = textAttrs.has("textlength");
  const rootTextLength = parseFirstLength(textAttrs.get("textlength"), textStyle.fontSize, refW);

  const drafts: TextLineDraft[] = [];
  let cursorX = baseX + baseDx;
  let cursorY = baseY + baseDy;
  let current: TextLineDraft | null = null;

  const flush = () => {
    if (!current) return;
    const trimmed = current.text.replace(/\s+/g, " ").trim();
    if (trimmed.length > 0) {
      // Re-measure whitespace-collapsed line accurately when leading/trailing spaces were trimmed.
      if (trimmed !== current.text) {
        const ratio = trimmed.length / Math.max(1, current.text.length);
        current.width = current.width * ratio;
        current.text = trimmed;
      }
      drafts.push(current);
    }
    current = null;
  };

  const appendSegment = (
    rawText: string,
    segStyle: SvgStyleState,
    segLine: number,
    segHasTextLength: boolean,
    segTextLength: number | null,
  ) => {
    const collapsed = rawText.replace(/\s+/g, " ");
    if (!collapsed || (collapsed === " " && !current)) return;
    const w = estimateTextWidthPx(collapsed, segStyle.fontSize, segStyle.fontFamily, segStyle.letterSpacing);
    if (!current) {
      current = {
        text: collapsed,
        anchorX: cursorX,
        cursorY,
        width: w,
        maxFontSize: segStyle.fontSize,
        textAnchor: segStyle.textAnchor,
        dominantBaseline: segStyle.dominantBaseline,
        hasTextLength: segHasTextLength,
        explicitTextLength: segTextLength,
        line: segLine,
      };
    } else {
      current.text += collapsed;
      current.width += w;
      if (segStyle.fontSize > current.maxFontSize) current.maxFontSize = segStyle.fontSize;
      if (segHasTextLength) current.hasTextLength = true;
    }
    cursorX += w;
  };

  const walkTextChildren = (
    node: HtmlElement,
    parentStyle: SvgStyleState,
    inheritedHasTextLength: boolean,
    inheritedTextLength: number | null,
  ) => {
    if (!hasChildNodes(node)) return;
    for (const child of node.childNodes) {
      if (isTextNode(child)) {
        appendSegment(
          child.value,
          parentStyle,
          child.sourceCodeLocation?.startLine ?? elementLine(node),
          inheritedHasTextLength,
          inheritedTextLength,
        );
        continue;
      }
      if (!isElement(child)) continue;
      const tag = child.tagName.toLowerCase();
      if (SKIP_SUBTREE_TAGS.has(tag) || tag === "textpath") continue;
      if (tag !== "tspan") continue;

      const cAttrs = getAttrMap(child);
      stack.push({ element: child, attrs: cAttrs });
      const { style: cStyle } = computeStyle(parentStyle, cAttrs, stack, rules, vars);
      if (cStyle.display !== "none" && cStyle.visibility !== "hidden" && cStyle.opacity > 0) {
        const tx = parseFirstLength(cAttrs.get("x"), cStyle.fontSize, refW);
        const ty = parseFirstLength(cAttrs.get("y"), cStyle.fontSize, refH);
        const tdx = parseFirstLength(cAttrs.get("dx"), cStyle.fontSize, refW);
        const tdy = parseFirstLength(cAttrs.get("dy"), cStyle.fontSize, refH);
        const startsNewLine = tx !== null || ty !== null || (tdy !== null && Math.abs(tdy) > 0.01);
        if (startsNewLine) {
          flush();
          if (tx !== null) cursorX = tx;
          if (ty !== null) cursorY = ty;
          if (tdx !== null) cursorX += tdx;
          if (tdy !== null) cursorY += tdy;
        } else if (tdx !== null) {
          cursorX += tdx;
        }
        const cHasTl = inheritedHasTextLength || cAttrs.has("textlength");
        const cTl = parseFirstLength(cAttrs.get("textlength"), cStyle.fontSize, refW) ?? inheritedTextLength;
        walkTextChildren(child, cStyle, cHasTl, cTl);
      }
      stack.pop();
    }
  };

  walkTextChildren(textEl, textStyle, rootHasTextLength, rootTextLength);
  flush();

  const yScale = matrixYScale(matrix);
  const out: ParsedTextLine[] = [];
  for (const draft of drafts) {
    const lineW = draft.explicitTextLength !== null && draft.explicitTextLength > 0 ? draft.explicitTextLength : draft.width;
    let x1 = draft.anchorX;
    let x2 = draft.anchorX + lineW;
    if (draft.textAnchor === "middle") {
      x1 = draft.anchorX - lineW / 2;
      x2 = draft.anchorX + lineW / 2;
    } else if (draft.textAnchor === "end") {
      x1 = draft.anchorX - lineW;
      x2 = draft.anchorX;
    }
    const vb = verticalBounds(draft.cursorY, draft.maxFontSize, draft.dominantBaseline);
    const box = transformBox(matrix, { x1, y1: vb.y1, x2, y2: vb.y2 });
    const anchorPoint = applyPoint(matrix, draft.anchorX, (vb.y1 + vb.y2) / 2);
    out.push({
      id: nextLineId(),
      textElementId,
      text: draft.text,
      box,
      w: box.x2 - box.x1,
      h: box.y2 - box.y1,
      anchorPoint,
      fontSize: draft.maxFontSize,
      effectiveFontSize: draft.maxFontSize * yScale,
      hasTextLength: draft.hasTextLength,
      paintOrder,
      line: draft.line,
      ownerRectId: null,
      ownerNodeCardId: null,
    });
  }
  return out;
}

// ---- SVG Path parser & curve sampler (backed by svg-pathdata) ----------------------------

interface SampledSubpath {
  points: Point[];
  closed: boolean;
}

function sampleCubic(p0: Point, p1: Point, p2: Point, p3: Point, steps = 10): Point[] {
  const pts: Point[] = [];
  for (let i = 1; i <= steps; i += 1) {
    const t = i / steps;
    const mt = 1 - t;
    pts.push({
      x: mt * mt * mt * p0.x + 3 * mt * mt * t * p1.x + 3 * mt * t * t * p2.x + t * t * t * p3.x,
      y: mt * mt * mt * p0.y + 3 * mt * mt * t * p1.y + 3 * mt * t * t * p2.y + t * t * t * p3.y,
    });
  }
  return pts;
}

function sampleQuad(p0: Point, p1: Point, p2: Point, steps = 8): Point[] {
  const pts: Point[] = [];
  for (let i = 1; i <= steps; i += 1) {
    const t = i / steps;
    const mt = 1 - t;
    pts.push({
      x: mt * mt * p0.x + 2 * mt * t * p1.x + t * t * p2.x,
      y: mt * mt * p0.y + 2 * mt * t * p1.y + t * t * p2.y,
    });
  }
  return pts;
}

/** Parses and samples all subpaths of an SVG `<path d="...">` attribute via `svg-pathdata` (never throws). */
export function sampleSvgPath(d: string): SampledSubpath[] {
  if (!d || !d.trim()) return [];

  const parsed: SVGCommand[] = [];
  try {
    const parser = new SVGPathDataParser();
    parser.parse(d, parsed);
    parser.finish(parsed);
  } catch {
    // Tolerate malformed or truncated `d` strings without throwing; sample any valid prefix commands.
  }
  if (parsed.length === 0) return [];

  let commands: SVGCommand[];
  try {
    commands = new SVGPathData(parsed).toAbs().normalizeST().aToC().commands;
  } catch {
    return [];
  }

  const subpaths: SampledSubpath[] = [];
  let currentSub: SampledSubpath | null = null;
  let cur: Point = { x: 0, y: 0 };
  let start: Point = { x: 0, y: 0 };

  const ensureSubpath = () => {
    if (!currentSub) {
      currentSub = { points: [{ ...cur }], closed: false };
      subpaths.push(currentSub);
    }
  };

  for (const cmd of commands) {
    switch (cmd.type) {
      case SVGPathData.MOVE_TO: {
        cur = { x: cmd.x, y: cmd.y };
        start = { ...cur };
        currentSub = { points: [{ ...cur }], closed: false };
        subpaths.push(currentSub);
        break;
      }
      case SVGPathData.LINE_TO: {
        ensureSubpath();
        cur = { x: cmd.x, y: cmd.y };
        currentSub!.points.push({ ...cur });
        break;
      }
      case SVGPathData.HORIZ_LINE_TO: {
        ensureSubpath();
        cur = { x: cmd.x, y: cur.y };
        currentSub!.points.push({ ...cur });
        break;
      }
      case SVGPathData.VERT_LINE_TO: {
        ensureSubpath();
        cur = { x: cur.x, y: cmd.y };
        currentSub!.points.push({ ...cur });
        break;
      }
      case SVGPathData.CURVE_TO: {
        ensureSubpath();
        const p1 = { x: cmd.x1, y: cmd.y1 };
        const p2 = { x: cmd.x2, y: cmd.y2 };
        const p3 = { x: cmd.x, y: cmd.y };
        currentSub!.points.push(...sampleCubic(cur, p1, p2, p3));
        cur = p3;
        break;
      }
      case SVGPathData.QUAD_TO: {
        ensureSubpath();
        const p1 = { x: cmd.x1, y: cmd.y1 };
        const p2 = { x: cmd.x, y: cmd.y };
        currentSub!.points.push(...sampleQuad(cur, p1, p2));
        cur = p2;
        break;
      }
      case SVGPathData.CLOSE_PATH: {
        if (currentSub) {
          currentSub.closed = true;
          if (Math.hypot(start.x - cur.x, start.y - cur.y) > 1e-4) {
            currentSub.points.push({ ...start });
          }
          cur = { ...start };
        }
        break;
      }
    }
  }

  return subpaths;
}

function buildConnector(
  rawPoints: readonly Point[],
  matrix: Matrix2D,
  id: number,
  effStrokeOpacity: number,
  hasMarker: boolean,
  isDashed: boolean,
  paintOrder: number,
  line: number,
): ParsedConnector | null {
  if (rawPoints.length < 2) return null;
  const pts = rawPoints.map((p) => applyPoint(matrix, p.x, p.y));
  const segments: ConnectorSegment[] = [];
  let totalLength = 0;
  for (let i = 0; i < pts.length - 1; i += 1) {
    const p0 = pts[i]!;
    const p1 = pts[i + 1]!;
    const len = Math.hypot(p1.x - p0.x, p1.y - p0.y);
    if (len < 1e-4) continue;
    segments.push({ p0, p1, len, cumStart: totalLength });
    totalLength += len;
  }
  if (segments.length === 0 || totalLength < 24) return null;
  return {
    id,
    segments,
    startPoint: pts[0]!,
    endPoint: pts[pts.length - 1]!,
    totalLength,
    effStrokeOpacity,
    hasMarker,
    isDashed,
    paintOrder,
    line,
  };
}

// ---- Geometry & Liang-Barsky intersection ------------------------------------------------

function pointInBox(p: Point, box: AABB, pad = 0): boolean {
  return p.x >= box.x1 - pad && p.x <= box.x2 + pad && p.y >= box.y1 - pad && p.y <= box.y2 + pad;
}

function boxOverlap(a: AABB, b: AABB): { ow: number; oh: number } {
  const ow = Math.min(a.x2, b.x2) - Math.max(a.x1, b.x1);
  const oh = Math.min(a.y2, b.y2) - Math.max(a.y1, b.y1);
  return { ow, oh };
}

function boxArea(box: AABB): number {
  return Math.max(0, box.x2 - box.x1) * Math.max(0, box.y2 - box.y1);
}

/** Liang-Barsky segment-vs-AABB clipping. Returns entry/exit parameters `[u1, u2]` and clipped chord length. */
export function liangBarsky(
  p0: Point,
  p1: Point,
  box: AABB,
): { u1: number; u2: number; chord: number } | null {
  if (box.x1 >= box.x2 || box.y1 >= box.y2) return null;
  const dx = p1.x - p0.x;
  const dy = p1.y - p0.y;
  const p = [-dx, dx, -dy, dy];
  const q = [p0.x - box.x1, box.x2 - p0.x, p0.y - box.y1, box.y2 - p0.y];

  let u1 = 0;
  let u2 = 1;
  for (let i = 0; i < 4; i += 1) {
    const pi = p[i]!;
    const qi = q[i]!;
    if (Math.abs(pi) < 1e-9) {
      if (qi < 0) return null;
    } else {
      const t = qi / pi;
      if (pi < 0) {
        if (t > u2) return null;
        if (t > u1) u1 = t;
      } else {
        if (t < u1) return null;
        if (t < u2) u2 = t;
      }
    }
  }
  if (u1 > u2) return null;
  return { u1, u2, chord: (u2 - u1) * Math.hypot(dx, dy) };
}

function connectorBoxChordExcludingEndpoints(
  conn: ParsedConnector,
  box: AABB,
  endpointExclusionPx: number,
): number {
  let chord = 0;
  for (const seg of conn.segments) {
    const hit = liangBarsky(seg.p0, seg.p1, box);
    if (!hit) continue;
    const hitStartDist = seg.cumStart + hit.u1 * seg.len;
    const hitEndDist = seg.cumStart + hit.u2 * seg.len;
    const clampedStart = Math.max(hitStartDist, endpointExclusionPx);
    const clampedEnd = Math.min(hitEndDist, conn.totalLength - endpointExclusionPx);
    if (clampedEnd > clampedStart) {
      chord += clampedEnd - clampedStart;
    }
  }
  return chord;
}

function connectorHitsBoxExcludingEndpoints(
  conn: ParsedConnector,
  box: AABB,
  endpointExclusionPx: number,
  minChordPx: number,
): boolean {
  return connectorBoxChordExcludingEndpoints(conn, box, endpointExclusionPx) >= minChordPx;
}

// ---- ViewBox & 6-layer Rect semantic classification --------------------------------------

function parseViewBox(raw: string | undefined): ViewBox | null {
  if (!raw) return null;
  const nums = parseTransformNumbers(raw);
  if (nums.length !== 4) return null;
  const [x, y, w, h] = nums as [number, number, number, number];
  if (w <= 0 || h <= 0) return null;
  return { x, y, w, h };
}

function shouldSkipSvgElement(
  svg: HtmlElement,
  attrs: ReadonlyMap<string, string>,
  style: SvgStyleState,
  viewBox: ViewBox | null,
): boolean {
  if (style.display === "none" || style.visibility === "hidden" || style.opacity <= 0) return true;
  if (hasButtonOrLinkAncestor(svg)) return true;

  const hasText = hasTextDescendant(svg);
  if (hasText) return false;

  const wAttr = parseSvgAbsoluteLength(attrs.get("width"));
  const hAttr = parseSvgAbsoluteLength(attrs.get("height"));
  const effectiveW = wAttr ?? viewBox?.w ?? null;
  const effectiveH = hAttr ?? viewBox?.h ?? null;

  if (effectiveW !== null && effectiveH !== null && effectiveW <= 64 && effectiveH <= 64) {
    return true;
  }
  if (effectiveW !== null && effectiveW <= 64 && effectiveH === null) return true;
  if (effectiveH !== null && effectiveH <= 64 && effectiveW === null) return true;

  return false;
}

function rectContainsRect(outer: ParsedRect, inner: ParsedRect): boolean {
  if (outer.id === inner.id) return false;
  if (boxArea(outer.box) <= boxArea(inner.box) * 1.15) return false;
  const { ow, oh } = boxOverlap(outer.box, inner.box);
  if (ow <= 0 || oh <= 0) return false;
  const innerArea = Math.max(1, boxArea(inner.box));
  return (ow * oh) / innerArea >= 0.78;
}

function rectContainsTextCenter(rect: ParsedRect, text: ParsedTextLine): boolean {
  const cx = (text.box.x1 + text.box.x2) / 2;
  const cy = (text.box.y1 + text.box.y2) / 2;
  return pointInBox({ x: cx, y: cy }, rect.box, 2) || pointInBox(text.anchorPoint, rect.box, 2);
}

function classifyRects(
  rects: ParsedRect[],
  texts: readonly ParsedTextLine[],
  connectors: readonly ParsedConnector[],
  viewBox: ViewBox | null,
): void {
  // Compute fallback canvas dimensions from all primitives if viewBox is missing.
  let vbW = viewBox?.w ?? 0;
  let vbH = viewBox?.h ?? 0;
  if (vbW <= 0 || vbH <= 0) {
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const r of rects) {
      if (r.box.x1 < minX) minX = r.box.x1;
      if (r.box.y1 < minY) minY = r.box.y1;
      if (r.box.x2 > maxX) maxX = r.box.x2;
      if (r.box.y2 > maxY) maxY = r.box.y2;
    }
    vbW = Math.max(1, maxX - minX);
    vbH = Math.max(1, maxY - minY);
  }
  const vbArea = Math.max(1, vbW * vbH);

  // Count texts whose center/anchor lies inside each rect and painted after it.
  const textsInside = new Map<number, ParsedTextLine[]>();
  for (const r of rects) {
    const inside: ParsedTextLine[] = [];
    for (const t of texts) {
      if (t.paintOrder > r.paintOrder && rectContainsTextCenter(r, t)) inside.push(t);
    }
    textsInside.set(r.id, inside);
  }

  // Pass 1: CanvasBackdrop and TinyDecorative.
  for (const r of rects) {
    const area = boxArea(r.box);
    if ((r.w >= vbW * 0.8 && r.h >= vbH * 0.8) || area >= vbArea * 0.65) {
      r.role = "CanvasBackdrop";
      continue;
    }
    const contained = textsInside.get(r.id) ?? [];
    if (r.w < 16 || r.h < 12 || (r.w <= 34 && r.h <= 34 && contained.length === 0)) {
      r.role = "TinyDecorative";
      continue;
    }
    r.role = "NodeCard";
  }

  // Pass 2: CardHeaderStrip (flush top/bottom band inside a larger non-backdrop rect).
  const structural = rects.filter((r) => r.role !== "CanvasBackdrop" && r.role !== "TinyDecorative");
  for (const r of structural) {
    for (const outer of structural) {
      if (outer.id === r.id) continue;
      if (r.paintOrder < outer.paintOrder) continue;
      const sameWidth = r.w >= outer.w * 0.86 && r.w <= outer.w + 4;
      const horizAligned = Math.abs(r.box.x1 - outer.box.x1) <= 4 && Math.abs(r.box.x2 - outer.box.x2) <= 4;
      const isBandHeight = r.h <= Math.min(48, outer.h * 0.45);
      const flushTopOrBottom =
        Math.abs(r.box.y1 - outer.box.y1) <= 4 || Math.abs(r.box.y2 - outer.box.y2) <= 4;
      if (sameWidth && horizAligned && isBandHeight && flushTopOrBottom && outer.h >= r.h * 1.8) {
        r.role = "CardHeaderStrip";
        r.parentCardId = outer.id;
        break;
      }
    }
  }

  // Pass 3: TextPillBg (small pill around single-row text on top of a connector, inside a card, or compact badge).
  for (const r of structural) {
    if (r.role !== "NodeCard") continue;
    if (r.h > 32 || r.w > 260) continue;
    const contained = textsInside.get(r.id) ?? [];
    if (contained.length === 0) continue;

    // Check if painted after a connector passing through it (classic edge-label pill).
    const coversConnector = connectors.some(
      (c) =>
        r.paintOrder > c.paintOrder &&
        connectorHitsBoxExcludingEndpoints(c, r.box, 4, 2),
    );
    // Check if contained inside another larger non-backdrop card/group.
    const insideLarger = structural.some((outer) => outer.role === "NodeCard" && rectContainsRect(outer, r));
    // Check if no connector terminates cleanly at this rect without crossing through.
    const hasEndpointConnector = connectors.some(
      (c) => pointInBox(c.startPoint, r.box, 12) || pointInBox(c.endPoint, r.box, 12),
    );

    if (coversConnector || insideLarger || (r.h <= 28 && !hasEndpointConnector)) {
      r.role = "TextPillBg";
    }
  }

  // Pass 4: GroupContainer (large container w>450 && h>220, encloses >=2 cards, or dashed/translucent swimlane).
  const cardCandidates = structural.filter((r) => r.role === "NodeCard");
  for (const r of cardCandidates) {
    const enclosedCards = cardCandidates.filter((other) => rectContainsRect(r, other));
    const isLargeBox = r.w > 450 && r.h > 220;
    const isDashedSwimlane = r.hasDashedStroke && r.w >= 160 && r.h >= 100;
    const isTranslucentSwimlane =
      (!r.hasVisibleFill || r.effFillOpacity < 0.35) &&
      r.w >= 200 &&
      r.h >= 120 &&
      (enclosedCards.length >= 1 || (r.w >= 320 && r.h >= 160));
    if (isLargeBox || enclosedCards.length >= 2 || isDashedSwimlane || isTranslucentSwimlane) {
      r.role = "GroupContainer";
    }
  }

  // Bind TextPillBg elements that sit inside a NodeCard to that parent NodeCard.
  const nodeCards = rects.filter((r) => r.role === "NodeCard");
  for (const r of rects) {
    if (r.role !== "TextPillBg") continue;
    let bestParent: ParsedRect | null = null;
    for (const card of nodeCards) {
      if (rectContainsRect(card, r)) {
        if (!bestParent || boxArea(card.box) < boxArea(bestParent.box)) bestParent = card;
      }
    }
    if (bestParent) r.parentCardId = bestParent.id;
  }
}

function assignTextOwners(texts: ParsedTextLine[], rects: readonly ParsedRect[]): void {
  const rectById = new Map(rects.map((r) => [r.id, r]));
  const eligible = rects.filter(
    (r) => r.role === "TextPillBg" || r.role === "CardHeaderStrip" || r.role === "NodeCard",
  );

  for (const text of texts) {
    let bestOwner: ParsedRect | null = null;
    for (const r of eligible) {
      if (text.paintOrder <= r.paintOrder) continue;
      // Require the text anchor point to lie strictly within the rect bounds so nearby floating
      // edge labels outside a NodeCard are never mistakenly absorbed as card-owned text.
      const inVert = text.anchorPoint.y >= r.box.y1 && text.anchorPoint.y <= r.box.y2;
      const inHoriz = text.anchorPoint.x >= r.box.x1 && text.anchorPoint.x <= r.box.x2;
      if (!inVert || !inHoriz) continue;
      if (!bestOwner || boxArea(r.box) < boxArea(bestOwner.box)) {
        bestOwner = r;
      }
    }
    if (bestOwner) {
      text.ownerRectId = bestOwner.id;
      if (bestOwner.role === "NodeCard") {
        text.ownerNodeCardId = bestOwner.id;
      } else if (bestOwner.parentCardId !== null) {
        const parent = rectById.get(bestOwner.parentCardId);
        if (parent?.role === "NodeCard") text.ownerNodeCardId = parent.id;
      }
    }
  }
}

function labelForCard(card: ParsedRect, texts: readonly ParsedTextLine[]): string {
  const cardTexts = texts.filter((t) => t.ownerNodeCardId === card.id);
  if (cardTexts.length > 0) return truncateText(cardTexts[0]!.text, 36);
  return `rect(${Math.round(card.box.x1)},${Math.round(card.box.y1)} ${Math.round(card.w)}x${Math.round(card.h)})`;
}

function truncateText(text: string, maxLen = 32): string {
  const cleaned = text.replace(/\s+/g, " ").trim();
  return cleaned.length <= maxLen ? cleaned : `${cleaned.slice(0, maxLen - 1)}...`;
}

// ---- Single-<svg> auditor ----------------------------------------------------------------

function auditSingleSvg(
  svg: HtmlElement,
  rules: readonly ParsedSelectorChain[],
  vars: ReadonlyMap<string, string>,
  file: string,
): SvgGateFinding[] {
  const svgAttrs = getAttrMap(svg);
  const rootStack: AncestorFrame[] = [{ element: svg, attrs: svgAttrs }];
  // Include outer ancestors so rules like `.diagram svg text` match properly.
  let p = svg.parentNode;
  while (p && isElement(p)) {
    rootStack.unshift({ element: p, attrs: getAttrMap(p) });
    p = p.parentNode;
  }

  const { style: svgStyle } = computeStyle(DEFAULT_STYLE, svgAttrs, rootStack, rules, vars);
  const viewBox = parseViewBox(svgAttrs.get("viewbox"));

  if (shouldSkipSvgElement(svg, svgAttrs, svgStyle, viewBox)) {
    return [];
  }

  const findings: SvgGateFinding[] = [];
  const counts = new Map<SvgRule, number>();
  const push = (rule: SvgRule, level: "error" | "warn", line: number, message: string, hint: string) => {
    const count = counts.get(rule) ?? 0;
    if (count >= MAX_FINDINGS_PER_RULE_PER_SVG) return;
    counts.set(rule, count + 1);
    findings.push({ file, line, rule, level, category: "svg", message, hint });
  };

  // Rule 1: svg-missing-viewbox
  if (!viewBox) {
    push(
      "svg-missing-viewbox",
      "error",
      elementLine(svg),
      `<svg> is missing a valid viewBox attribute; responsive scaling and mobile pan/zoom require viewBox="minX minY width height"`,
      `Add viewBox="0 0 <width> <height>" to <svg> matching its diagram coordinate canvas.`,
    );
  }

  const rects: ParsedRect[] = [];
  const texts: ParsedTextLine[] = [];
  const connectors: ParsedConnector[] = [];

  const refW = viewBox?.w ?? parseSvgAbsoluteLength(svgAttrs.get("width")) ?? 0;
  const refH = viewBox?.h ?? parseSvgAbsoluteLength(svgAttrs.get("height")) ?? 0;
  const refDiag = refW > 0 && refH > 0 ? Math.hypot(refW, refH) / Math.SQRT2 : Math.max(refW, refH);

  let paintOrder = 0;
  let rectIdSeq = 0;
  let textElIdSeq = 0;
  let textLineIdSeq = 0;
  let connIdSeq = 0;

  const walkSvg = (node: HtmlElement, parentStyle: SvgStyleState, parentMatrix: Matrix2D, isRootSvg: boolean) => {
    const tag = node.tagName.toLowerCase();
    if (!isRootSvg && SKIP_SUBTREE_TAGS.has(tag)) return;

    const attrs = isRootSvg ? svgAttrs : getAttrMap(node);
    if (!isRootSvg) rootStack.push({ element: node, attrs });

    const { style, cssTransform } = isRootSvg
      ? { style: svgStyle, cssTransform: undefined }
      : computeStyle(parentStyle, attrs, rootStack, rules, vars);

    if (style.display === "none" || style.opacity <= 0) {
      if (!isRootSvg) rootStack.pop();
      return;
    }

    let matrix = parentMatrix;
    if (!isRootSvg) {
      const attrTransform = attrs.get("transform");
      if (attrTransform) matrix = mulMatrix(matrix, parseTransform(attrTransform));
      if (cssTransform) matrix = mulMatrix(matrix, parseTransform(cssTransform));
      if (tag === "svg") {
        const nx = parseSvgCoord(attrs.get("x"), refW, 0);
        const ny = parseSvgCoord(attrs.get("y"), refH, 0);
        if (nx !== 0 || ny !== 0) matrix = mulMatrix(matrix, [1, 0, 0, 1, nx, ny]);
      }
    }

    const isVisibleLeaf = style.visibility !== "hidden";

    if (isVisibleLeaf && tag === "rect") {
      const x = parseSvgCoord(attrs.get("x"), refW, 0);
      const y = parseSvgCoord(attrs.get("y"), refH, 0);
      const w = parseSvgCoord(attrs.get("width"), refW, 0);
      const h = parseSvgCoord(attrs.get("height"), refH, 0);
      const rx = parseSvgCoord(attrs.get("rx"), refW, 0);
      const ry = parseSvgCoord(attrs.get("ry"), refH, rx);
      const effFillOpacity = style.opacity * style.fillOpacity * parseColorAlpha(style.fill);
      const effStrokeOpacity = style.opacity * style.strokeOpacity * parseColorAlpha(style.stroke);
      const hasVisibleFill = effFillOpacity > 0.05;
      const hasVisibleStroke = effStrokeOpacity > 0.05 && style.strokeWidth > 0;
      if (w > 0 && h > 0 && (hasVisibleFill || hasVisibleStroke)) {
        paintOrder += 1;
        rectIdSeq += 1;
        const box = transformBox(matrix, { x1: x, y1: y, x2: x + w, y2: y + h });
        rects.push({
          id: rectIdSeq,
          box,
          w: box.x2 - box.x1,
          h: box.y2 - box.y1,
          rx,
          ry,
          fill: style.fill,
          effFillOpacity,
          stroke: style.stroke,
          effStrokeOpacity,
          strokeWidth: style.strokeWidth,
          hasDashedStroke: style.strokeDasharray !== "none" && style.strokeDasharray !== "",
          hasVisibleFill,
          hasOpaqueFill: effFillOpacity >= 0.85,
          paintOrder,
          line: elementLine(node),
          role: "NodeCard",
          parentCardId: null,
        });
      }
    } else if (isVisibleLeaf && (tag === "circle" || tag === "ellipse")) {
      const cx = parseSvgCoord(attrs.get("cx"), refW, 0);
      const cy = parseSvgCoord(attrs.get("cy"), refH, 0);
      const rx = tag === "circle"
        ? parseSvgCoord(attrs.get("r"), refDiag, 0)
        : parseSvgCoord(attrs.get("rx"), refW, 0);
      const ry = tag === "circle"
        ? rx
        : parseSvgCoord(attrs.get("ry"), refH, 0);
      const effFillOpacity = style.opacity * style.fillOpacity * parseColorAlpha(style.fill);
      const effStrokeOpacity = style.opacity * style.strokeOpacity * parseColorAlpha(style.stroke);
      const hasVisibleFill = effFillOpacity > 0.05;
      const hasVisibleStroke = effStrokeOpacity > 0.05 && style.strokeWidth > 0;
      if (rx > 0 && ry > 0 && (hasVisibleFill || hasVisibleStroke)) {
        paintOrder += 1;
        // Register opaque/filled circles & ellipses as shape containers (skip hollow decorative rings).
        if (effFillOpacity >= 0.35) {
          rectIdSeq += 1;
          const box = transformBox(matrix, { x1: cx - rx, y1: cy - ry, x2: cx + rx, y2: cy + ry });
          rects.push({
            id: rectIdSeq,
            box,
            w: box.x2 - box.x1,
            h: box.y2 - box.y1,
            rx,
            ry,
            fill: style.fill,
            effFillOpacity,
            stroke: style.stroke,
            effStrokeOpacity,
            strokeWidth: style.strokeWidth,
            hasDashedStroke: style.strokeDasharray !== "none" && style.strokeDasharray !== "",
            hasVisibleFill,
            hasOpaqueFill: effFillOpacity >= 0.85,
            paintOrder,
            line: elementLine(node),
            role: "NodeCard",
            parentCardId: null,
          });
        }
      }
    } else if (isVisibleLeaf && tag === "text") {
      paintOrder += 1;
      textElIdSeq += 1;
      const lines = collectTextLines(
        node,
        attrs,
        style,
        matrix,
        rootStack,
        rules,
        vars,
        textElIdSeq,
        paintOrder,
        () => {
          textLineIdSeq += 1;
          return textLineIdSeq;
        },
        refW,
        refH,
      );
      texts.push(...lines);
      if (!isRootSvg) rootStack.pop();
      return;
    } else if (isVisibleLeaf && (tag === "line" || tag === "polyline" || tag === "path")) {
      paintOrder += 1;
      const effStrokeOpacity = style.opacity * style.strokeOpacity * parseColorAlpha(style.stroke);
      const effFillOpacity = style.opacity * style.fillOpacity * parseColorAlpha(style.fill);
      const hasStroke = effStrokeOpacity >= 0.25 && style.strokeWidth > 0;
      const hasMarker = Boolean(attrs.get("marker-end") || attrs.get("marker-start") || attrs.get("marker-mid"));
      const isDashed = style.strokeDasharray !== "none" && style.strokeDasharray !== "";

      if (hasStroke) {
        if (tag === "line") {
          const x1 = parseSvgCoord(attrs.get("x1"), refW, 0);
          const y1 = parseSvgCoord(attrs.get("y1"), refH, 0);
          const x2 = parseSvgCoord(attrs.get("x2"), refW, 0);
          const y2 = parseSvgCoord(attrs.get("y2"), refH, 0);
          connIdSeq += 1;
          const conn = buildConnector(
            [{ x: x1, y: y1 }, { x: x2, y: y2 }],
            matrix,
            connIdSeq,
            effStrokeOpacity,
            hasMarker,
            isDashed,
            paintOrder,
            elementLine(node),
          );
          if (conn) connectors.push(conn);
        } else if (tag === "polyline") {
          const nums = parseTransformNumbers(attrs.get("points") ?? "");
          const pts: Point[] = [];
          for (let i = 0; i + 1 < nums.length; i += 2) {
            pts.push({ x: nums[i]!, y: nums[i + 1]! });
          }
          const startEndDist =
            pts.length >= 3 ? Math.hypot(pts[0]!.x - pts[pts.length - 1]!.x, pts[0]!.y - pts[pts.length - 1]!.y) : Infinity;
          if (!(startEndDist < 2 && effFillOpacity > 0.05)) {
            connIdSeq += 1;
            const conn = buildConnector(pts, matrix, connIdSeq, effStrokeOpacity, hasMarker, isDashed, paintOrder, elementLine(node));
            if (conn) connectors.push(conn);
          }
        } else if (tag === "path") {
          const d = attrs.get("d") ?? "";
          const subpaths = sampleSvgPath(d);
          for (const sub of subpaths) {
            if (sub.points.length < 2) continue;
            const first = sub.points[0]!;
            const last = sub.points[sub.points.length - 1]!;
            const isClosedLoop = sub.closed || (sub.points.length >= 4 && Math.hypot(first.x - last.x, first.y - last.y) < 2);
            // Exclude closed shapes (filled icons, path-drawn cards, cylinders, diamonds, arrowheads).
            if (isClosedLoop) continue;
            connIdSeq += 1;
            const conn = buildConnector(sub.points, matrix, connIdSeq, effStrokeOpacity, hasMarker, isDashed, paintOrder, elementLine(node));
            if (conn) connectors.push(conn);
          }
        }
      }
    } else if (hasChildNodes(node)) {
      for (const child of node.childNodes) {
        if (isElement(child)) walkSvg(child, style, matrix, false);
      }
    }

    if (!isRootSvg) rootStack.pop();
  };

  walkSvg(svg, svgStyle, IDENTITY_MATRIX, true);

  // Filter out full-bleed faint background grid lines spanning the entire canvas.
  const activeConnectors = connectors.filter((c) => {
    if (c.effStrokeOpacity < 0.25) return false;
    if (!c.hasMarker && viewBox && c.effStrokeOpacity < 0.35) {
      const spanX = Math.abs(c.endPoint.x - c.startPoint.x);
      const spanY = Math.abs(c.endPoint.y - c.startPoint.y);
      if (spanX >= viewBox.w * 0.9 || spanY >= viewBox.h * 0.9) return false;
    }
    return true;
  });

  classifyRects(rects, texts, activeConnectors, viewBox);
  assignTextOwners(texts, rects);

  const rectById = new Map(rects.map((r) => [r.id, r]));
  const nodeCards = rects.filter((r) => r.role === "NodeCard");

  // Rule 2: svg-tiny-text (<10px warn, <8px error)
  for (const t of texts) {
    if (t.effectiveFontSize < 8) {
      push(
        "svg-tiny-text",
        "error",
        t.line,
        `SVG text "${truncateText(t.text)}" renders at ${t.effectiveFontSize.toFixed(1)}px (<8px is unreadable)`,
        `Increase font-size to at least 11px-12px (or adjust parent transform scale) so diagram labels stay legible.`,
      );
    } else if (t.effectiveFontSize < 10) {
      push(
        "svg-tiny-text",
        "warn",
        t.line,
        `SVG text "${truncateText(t.text)}" renders at ${t.effectiveFontSize.toFixed(1)}px (recommended minimum is 10px)`,
        `Increase font-size to at least 11px-12px for comfortable desktop and mobile readability.`,
      );
    }
  }

  // Rule 3: svg-text-overflow (>6px outside ownerRect or pillRect; skip textLength)
  for (const t of texts) {
    if (t.hasTextLength || t.ownerRectId === null) continue;
    const owner = rectById.get(t.ownerRectId);
    if (!owner) continue;
    const overflowLeft = Math.max(0, owner.box.x1 - t.box.x1);
    const overflowRight = Math.max(0, t.box.x2 - owner.box.x2);
    const overflowTop = Math.max(0, owner.box.y1 - t.box.y1);
    const overflowBottom = Math.max(0, t.box.y2 - owner.box.y2);
    const maxOverflow = Math.max(overflowLeft, overflowRight, overflowTop, overflowBottom);
    if (maxOverflow > 6) {
      const containerLabel = owner.role === "TextPillBg" ? "pill background" : owner.role === "CardHeaderStrip" ? "card header" : "node card";
      push(
        "svg-text-overflow",
        "error",
        t.line,
        `SVG text "${truncateText(t.text)}" overflows its ${containerLabel} by ${Math.round(maxOverflow)}px (text ~${Math.round(t.w)}px vs box ${Math.round(owner.w)}x${Math.round(owner.h)}px)`,
        `Widen the enclosing ${containerLabel} by at least ${Math.ceil(maxOverflow * 2 + 12)}px, shorten the label, or wrap across <tspan> lines.`,
      );
    }
  }

  // Rule 4: svg-connector-crosses-text
  const reportedConnText = new Set<string>();
  for (const conn of activeConnectors) {
    for (const t of texts) {
      const pairKey = `${conn.id}:${t.textElementId}`;
      if (reportedConnText.has(pairKey)) continue;

      // Skip when an opaque rect (TextPillBg or NodeCard) enclosing this text is painted AFTER the connector.
      const owner = t.ownerRectId !== null ? rectById.get(t.ownerRectId) : undefined;
      const ownerCard = t.ownerNodeCardId !== null ? rectById.get(t.ownerNodeCardId) : undefined;
      const maskedByOwner = owner && owner.hasOpaqueFill && owner.paintOrder > conn.paintOrder && t.paintOrder > owner.paintOrder;
      const maskedByCard = ownerCard && ownerCard.hasOpaqueFill && ownerCard.paintOrder > conn.paintOrder && t.paintOrder > ownerCard.paintOrder;
      if (maskedByOwner || maskedByCard) continue;

      // Shrink vertically by 1px to avoid false positives on adjacent underlines or grazing lines.
      const vShrink = t.h > 6 ? 1 : 0;
      const hitBox: AABB = {
        x1: t.box.x1,
        y1: t.box.y1 + vShrink,
        x2: t.box.x2,
        y2: t.box.y2 - vShrink,
      };

      if (connectorHitsBoxExcludingEndpoints(conn, hitBox, 8, 3)) {
        reportedConnText.add(pairKey);
        push(
          "svg-connector-crosses-text",
          "error",
          conn.line,
          `SVG connector (L${conn.line}) crosses text "${truncateText(t.text)}" (L${t.line})`,
          `Route the connector around "${truncateText(t.text)}" with >=12px clearance, or paint an opaque pill <rect> behind the label after the connector.`,
        );
      }
    }
  }

  // Rule 5: svg-connector-crosses-box (warn; non-endpoint NodeCard inset 6px, chord >=12px, skip within 14px of endpoints)
  for (const conn of activeConnectors) {
    for (const card of nodeCards) {
      // Exclude start/end cards (and internal divider lines whose start & end are both inside the card).
      if (pointInBox(conn.startPoint, card.box, 14) || pointInBox(conn.endPoint, card.box, 14)) continue;
      const inset: AABB = {
        x1: card.box.x1 + 6,
        y1: card.box.y1 + 6,
        x2: card.box.x2 - 6,
        y2: card.box.y2 - 6,
      };
      if (inset.x1 >= inset.x2 || inset.y1 >= inset.y2) continue;
      const chord = connectorBoxChordExcludingEndpoints(conn, inset, 14);
      if (chord >= 12) {
        const cardName = labelForCard(card, texts);
        push(
          "svg-connector-crosses-box",
          "warn",
          conn.line,
          `SVG connector (L${conn.line}) passes through node card "${cardName}" (${Math.round(chord)}px inside card bounds)`,
          `Reroute the connector through the gap between cards (maintain >=48px card spacing) instead of crossing "${cardName}".`,
        );
      }
    }
  }

  // Rule 6: svg-label-overlap
  // Case A: text-on-text overlap (skip same <text>, same-coord halo stroke duplicates, and adjacent stacked lines)
  const reportedTextPairs = new Set<string>();
  for (let i = 0; i < texts.length; i += 1) {
    const a = texts[i]!;
    for (let j = i + 1; j < texts.length; j += 1) {
      const b = texts[j]!;
      if (a.textElementId === b.textElementId) continue;
      const pairKey = `${Math.min(a.textElementId, b.textElementId)}:${Math.max(a.textElementId, b.textElementId)}`;
      if (reportedTextPairs.has(pairKey)) continue;

      // Skip same-coordinate halo / stroke-outline text copies.
      if (
        a.text === b.text &&
        Math.abs(a.box.x1 - b.box.x1) <= 4 &&
        Math.abs(a.box.y1 - b.box.y1) <= 4
      ) {
        continue;
      }

      const { ow, oh } = boxOverlap(a.box, b.box);
      const minH = Math.min(a.h, b.h);
      // Require substantial vertical overlap (>= 4px and >= 35% of line height) so stacked adjacent lines never false-positive.
      if (ow >= 4 && oh >= Math.max(4, minH * 0.35)) {
        reportedTextPairs.add(pairKey);
        push(
          "svg-label-overlap",
          "error",
          b.line,
          `SVG text "${truncateText(a.text)}" (L${a.line}) overlaps "${truncateText(b.text)}" (L${b.line}) by ${Math.round(ow)}x${Math.round(oh)}px`,
          `Separate the labels vertically by at least 1.35x font-size or widen horizontal channel spacing (>=48px, >=80px with edge labels).`,
        );
      }
    }
  }

  // Case B: floating label overlaps nearby NodeCard >= 4px x 4px
  for (const t of texts) {
    const owner = t.ownerRectId !== null ? rectById.get(t.ownerRectId) : undefined;
    // Skip labels that belong inside a NodeCard (or its header / internal badge); those are checked by svg-text-overflow.
    if (t.ownerNodeCardId !== null) continue;
    // Skip labels that sit inside a CardHeaderStrip of a GroupContainer.
    if (owner?.role === "CardHeaderStrip") continue;

    for (const card of nodeCards) {
      const { ow, oh } = boxOverlap(t.box, card.box);
      if (ow >= 4 && oh >= 4) {
        const cardName = labelForCard(card, texts);
        push(
          "svg-label-overlap",
          "error",
          t.line,
          `Floating SVG label "${truncateText(t.text)}" (L${t.line}) overlaps nearby node card "${cardName}" by ${Math.round(ow)}x${Math.round(oh)}px`,
          `Widen the channel between cards to >=80px for labeled connectors and center "${truncateText(t.text)}" clear of "${cardName}".`,
        );
        break;
      }
    }
  }

  return findings;
}

function extractEmbeddedSvgStyleAsts(svg: HtmlElement): CssNode[] {
  const asts: CssNode[] = [];
  const visit = (node: HtmlElement) => {
    if (node.tagName.toLowerCase() === "style") {
      let css = "";
      if (hasChildNodes(node)) {
        for (const c of node.childNodes) {
          if (isTextNode(c)) css += c.value;
        }
      }
      if (css.trim()) {
        try {
          asts.push(parseCss(css, { context: "stylesheet", positions: true }));
        } catch {
          // Ignore malformed CSS blocks inside SVG.
        }
      }
      return;
    }
    if (hasChildNodes(node)) {
      for (const child of node.childNodes) {
        if (isElement(child)) visit(child);
      }
    }
  };
  visit(svg);
  return asts;
}

/** Audits every top-level `<svg>` element in a parsed page against deterministic geometry & readability rules. */
export function auditSvgElements(
  elements: readonly HtmlElement[],
  cssAsts: readonly CssNode[],
  file: string,
  options: SvgAuditOptions = {},
): SvgGateFinding[] {
  const topSvgs = elements.filter((el) => el.tagName.toLowerCase() === "svg" && !hasSvgAncestor(el));
  if (topSvgs.length === 0) return [];

  const { rules, vars } = extractCssRules(cssAsts, options.cssVars);
  const findings: SvgGateFinding[] = [];
  for (const svg of topSvgs) {
    const embeddedAsts = cssAsts.length === 0 ? extractEmbeddedSvgStyleAsts(svg) : [];
    if (embeddedAsts.length > 0) {
      const merged = extractCssRules(embeddedAsts, options.cssVars);
      findings.push(...auditSingleSvg(svg, [...rules, ...merged.rules], new Map([...vars, ...merged.vars]), file));
    } else {
      findings.push(...auditSingleSvg(svg, rules, vars, file));
    }
  }
  return findings;
}
