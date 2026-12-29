import type * as csstree from "css-tree";
import { parse as parseCssColor } from "culori";
import { parseCss, type CssNode } from "../css-ast";
import {
  hasChildNodes,
  isElement,
  isTextNode,
  SVG_RELEVANT_PROPS,
  type AncestorFrame,
  type HtmlElement,
  type ParsedSelectorChain,
  type ParsedSelectorPart,
  type SvgStyleState,
} from "./types";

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

export function extractCssRules(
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

const EMPTY_CLASS_SET: ReadonlySet<string> = new Set<string>();
const elementClassSetCache = new WeakMap<HtmlElement, ReadonlySet<string>>();

/** Returns a precomputed, WeakMap-cached class token set per SVG/HTML element (eliminates repeated regex splits). */
function getElementClassSet(element: HtmlElement, attrs: ReadonlyMap<string, string>): ReadonlySet<string> {
  let cached = elementClassSetCache.get(element);
  if (cached !== undefined) return cached;
  const raw = attrs.get("class");
  if (!raw || !raw.trim()) {
    cached = EMPTY_CLASS_SET;
  } else {
    const set = new Set<string>();
    for (const token of raw.trim().split(/\s+/)) {
      if (token) set.add(token);
    }
    cached = set;
  }
  elementClassSetCache.set(element, cached);
  return cached;
}

interface RuleBucketIndex {
  byId: Map<string, ParsedSelectorChain[]>;
  byClass: Map<string, ParsedSelectorChain[]>;
  byTag: Map<string, ParsedSelectorChain[]>;
  universal: ParsedSelectorChain[];
}

const ruleBucketCache = new WeakMap<readonly ParsedSelectorChain[], RuleBucketIndex>();

function getRuleBuckets(rules: readonly ParsedSelectorChain[]): RuleBucketIndex {
  let cached = ruleBucketCache.get(rules);
  if (cached) return cached;
  const byId = new Map<string, ParsedSelectorChain[]>();
  const byClass = new Map<string, ParsedSelectorChain[]>();
  const byTag = new Map<string, ParsedSelectorChain[]>();
  const universal: ParsedSelectorChain[] = [];
  for (const rule of rules) {
    const subject = rule.parts[rule.parts.length - 1];
    if (!subject) continue;
    if (subject.id) {
      let list = byId.get(subject.id);
      if (!list) { list = []; byId.set(subject.id, list); }
      list.push(rule);
    } else if (subject.classes.length > 0) {
      const key = subject.classes[0]!;
      let list = byClass.get(key);
      if (!list) { list = []; byClass.set(key, list); }
      list.push(rule);
    } else if (subject.tag) {
      let list = byTag.get(subject.tag);
      if (!list) { list = []; byTag.set(subject.tag, list); }
      list.push(rule);
    } else {
      universal.push(rule);
    }
  }
  cached = { byId, byClass, byTag, universal };
  ruleBucketCache.set(rules, cached);
  return cached;
}

function matchesPart(element: HtmlElement, attrs: ReadonlyMap<string, string>, part: ParsedSelectorPart): boolean {
  if (part.tag && element.tagName.toLowerCase() !== part.tag) return false;
  if (part.id && attrs.get("id") !== part.id) return false;
  if (part.classes.length > 0) {
    const classSet = getElementClassSet(element, attrs);
    if (classSet.size === 0) return false;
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

export function parseSvgAbsoluteLength(raw: string | undefined): number | null {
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

export function parseFirstLength(raw: string | undefined, refFontSize: number, viewBoxSpan?: number): number | null {
  if (!raw) return null;
  const first = raw.trim().split(/[\s,]+/, 1)[0];
  if (!first) return null;
  if (first.endsWith("%") && viewBoxSpan !== undefined && viewBoxSpan > 0) {
    const pct = Number(first.slice(0, -1));
    return Number.isFinite(pct) ? (pct / 100) * viewBoxSpan : null;
  }
  return parseLengthPx(first, refFontSize);
}

export function parseColorAlpha(raw: string | undefined): number {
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

function clamp01(n: number, fallback: number): number {
  if (!Number.isFinite(n)) return fallback;
  return Math.max(0, Math.min(1, n));
}

export function computeStyle(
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
  if (rules.length > 0 && stack.length > 0) {
    const buckets = getRuleBuckets(rules);
    const subject = stack[stack.length - 1]!;
    const subjectId = subject.attrs.get("id");
    if (subjectId) {
      const idRules = buckets.byId.get(subjectId);
      if (idRules) {
        for (const rule of idRules) {
          if (matchesChain(rule, stack)) matched.push(rule);
        }
      }
    }
    const classSet = getElementClassSet(subject.element, subject.attrs);
    if (classSet.size > 0 && buckets.byClass.size > 0) {
      for (const cls of classSet) {
        const clsRules = buckets.byClass.get(cls);
        if (!clsRules) continue;
        for (const rule of clsRules) {
          if (matchesChain(rule, stack)) matched.push(rule);
        }
      }
    }
    const tagRules = buckets.byTag.get(subject.element.tagName.toLowerCase());
    if (tagRules) {
      for (const rule of tagRules) {
        if (matchesChain(rule, stack)) matched.push(rule);
      }
    }
    for (const rule of buckets.universal) {
      if (matchesChain(rule, stack)) matched.push(rule);
    }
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

export function extractEmbeddedSvgStyleAsts(svg: HtmlElement): CssNode[] {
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
