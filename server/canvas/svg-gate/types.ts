import type { DefaultTreeAdapterTypes } from "parse5";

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

export type HtmlNode = DefaultTreeAdapterTypes.Node;
export type HtmlElement = DefaultTreeAdapterTypes.Element;
export type HtmlTextNode = DefaultTreeAdapterTypes.TextNode;
export type HtmlParentNode = DefaultTreeAdapterTypes.ParentNode;

export interface Matrix {
  a: number;
  b: number;
  c: number;
  d: number;
  e: number;
  f: number;
}

export interface TransformationMatrixModule {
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

export type Matrix2D = readonly [number, number, number, number, number, number];

export interface Point {
  x: number;
  y: number;
}

export interface AABB {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

export type RectRole =
  | "CanvasBackdrop"
  | "TinyDecorative"
  | "TextPillBg"
  | "CardHeaderStrip"
  | "GroupContainer"
  | "NodeCard";

export interface SvgStyleState {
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

export interface ParsedSelectorPart {
  tag?: string;
  id?: string;
  classes: string[];
  attrs: Array<{ name: string; value?: string }>;
}

export interface ParsedSelectorChain {
  /** Parts ordered from leftmost ancestor to rightmost subject. */
  parts: ParsedSelectorPart[];
  /** Combinators between parts[i] and parts[i+1]: " " (descendant) or ">" (child). */
  combinators: Array<" " | ">">;
  specificity: number;
  order: number;
  declarations: Map<string, string>;
}

export interface AncestorFrame {
  element: HtmlElement;
  attrs: Map<string, string>;
}

export interface ParsedRect {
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

export interface ParsedTextLine {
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

export interface ConnectorSegment {
  p0: Point;
  p1: Point;
  len: number;
  cumStart: number;
}

export interface ParsedConnector {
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

export interface ViewBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface SampledSubpath {
  points: Point[];
  closed: boolean;
}

export const MAX_FINDINGS_PER_RULE_PER_SVG = 6;

export const SKIP_SUBTREE_TAGS = new Set([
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

export const SKIP_ANCESTOR_TAGS = new Set(["button", "a"]);

export const DEFAULT_STYLE: SvgStyleState = {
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

export const SVG_RELEVANT_PROPS = new Set([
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

export function isElement(node: HtmlNode): node is HtmlElement {
  return "tagName" in node;
}

export function isTextNode(node: HtmlNode): node is HtmlTextNode {
  return node.nodeName === "#text";
}

export function hasChildNodes(node: HtmlNode): node is HtmlParentNode {
  return "childNodes" in node && Array.isArray(node.childNodes);
}

export function elementLine(element: HtmlElement): number {
  const loc = element.sourceCodeLocation;
  return loc?.startTag?.startLine ?? loc?.startLine ?? 1;
}

export function getAttrMap(element: HtmlElement): Map<string, string> {
  const out = new Map<string, string>();
  for (const attr of element.attrs) {
    const key = attr.prefix ? `${attr.prefix}:${attr.name}` : attr.name;
    out.set(key.toLowerCase(), attr.value);
  }
  return out;
}

export function hasTextDescendant(element: HtmlElement): boolean {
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

export function hasButtonOrLinkAncestor(element: HtmlElement): boolean {
  let parent = element.parentNode;
  while (parent && isElement(parent)) {
    const tag = parent.tagName.toLowerCase();
    if (SKIP_ANCESTOR_TAGS.has(tag)) return true;
    parent = parent.parentNode;
  }
  return false;
}

export function hasSvgAncestor(element: HtmlElement): boolean {
  let parent = element.parentNode;
  while (parent && isElement(parent)) {
    if (parent.tagName.toLowerCase() === "svg") return true;
    parent = parent.parentNode;
  }
  return false;
}
