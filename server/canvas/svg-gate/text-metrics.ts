import { computeStyle, parseFirstLength } from "./css-cascade";
import { applyPoint, matrixYScale, transformBox } from "./geometry";
import {
  elementLine,
  getAttrMap,
  hasChildNodes,
  isElement,
  isTextNode,
  SKIP_SUBTREE_TAGS,
  type AncestorFrame,
  type HtmlElement,
  type Matrix2D,
  type ParsedSelectorChain,
  type ParsedTextLine,
  type SvgStyleState,
} from "./types";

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

export function collectTextLines(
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
