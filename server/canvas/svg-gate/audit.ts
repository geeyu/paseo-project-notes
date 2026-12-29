import type { CssNode } from "../css-ast";
import {
  computeStyle,
  extractCssRules,
  extractEmbeddedSvgStyleAsts,
  parseColorAlpha,
  parseSvgAbsoluteLength,
  parseSvgCoord,
} from "./css-cascade";
import {
  boxArea,
  boxOverlap,
  buildConnector,
  connectorBoxChordExcludingEndpoints,
  connectorHitsBoxExcludingEndpoints,
  IDENTITY_MATRIX,
  mulMatrix,
  parseTransform,
  parseTransformNumbers,
  parseViewBox,
  pointInBox,
  sampleSvgPath,
  transformBox,
} from "./geometry";
import { collectTextLines } from "./text-metrics";
import {
  DEFAULT_STYLE,
  elementLine,
  getAttrMap,
  hasButtonOrLinkAncestor,
  hasChildNodes,
  hasSvgAncestor,
  hasTextDescendant,
  isElement,
  MAX_FINDINGS_PER_RULE_PER_SVG,
  SKIP_SUBTREE_TAGS,
  type AABB,
  type AncestorFrame,
  type HtmlElement,
  type Matrix2D,
  type ParsedConnector,
  type ParsedRect,
  type ParsedSelectorChain,
  type ParsedTextLine,
  type Point,
  type SvgAuditOptions,
  type SvgGateFinding,
  type SvgRule,
  type SvgStyleState,
  type ViewBox,
} from "./types";

// ---- ViewBox & 6-layer Rect semantic classification --------------------------------------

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

function computeConnectorBox(conn: ParsedConnector): AABB {
  let x1 = Infinity;
  let y1 = Infinity;
  let x2 = -Infinity;
  let y2 = -Infinity;
  for (const seg of conn.segments) {
    if (seg.p0.x < x1) x1 = seg.p0.x;
    if (seg.p0.y < y1) y1 = seg.p0.y;
    if (seg.p0.x > x2) x2 = seg.p0.x;
    if (seg.p0.y > y2) y2 = seg.p0.y;
    if (seg.p1.x < x1) x1 = seg.p1.x;
    if (seg.p1.y < y1) y1 = seg.p1.y;
    if (seg.p1.x > x2) x2 = seg.p1.x;
    if (seg.p1.y > y2) y2 = seg.p1.y;
  }
  return { x1, y1, x2, y2 };
}

function aabbDisjoint(a: AABB, b: AABB): boolean {
  return a.x2 < b.x1 || a.x1 > b.x2 || a.y2 < b.y1 || a.y1 > b.y2;
}

function classifyRects(
  rects: ParsedRect[],
  texts: readonly ParsedTextLine[],
  connectors: readonly ParsedConnector[],
  connectorBoxes: readonly AABB[],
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
    let coversConnector = false;
    for (let ci = 0; ci < connectors.length; ci += 1) {
      const c = connectors[ci]!;
      if (r.paintOrder <= c.paintOrder) continue;
      if (aabbDisjoint(connectorBoxes[ci]!, r.box)) continue;
      if (connectorHitsBoxExcludingEndpoints(c, r.box, 4, 2)) {
        coversConnector = true;
        break;
      }
    }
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

function buildCardLabelMap(texts: readonly ParsedTextLine[]): Map<number, string> {
  const byId = new Map<number, string>();
  for (const t of texts) {
    if (t.ownerNodeCardId !== null && !byId.has(t.ownerNodeCardId)) {
      byId.set(t.ownerNodeCardId, truncateText(t.text, 36));
    }
  }
  return byId;
}

function formatCardLabel(card: ParsedRect, cardLabelById: ReadonlyMap<number, string>): string {
  return (
    cardLabelById.get(card.id)
    ?? `rect(${Math.round(card.box.x1)},${Math.round(card.box.y1)} ${Math.round(card.w)}x${Math.round(card.h)})`
  );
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

  const activeConnectorBoxes = activeConnectors.map(computeConnectorBox);

  classifyRects(rects, texts, activeConnectors, activeConnectorBoxes, viewBox);
  assignTextOwners(texts, rects);

  const rectById = new Map(rects.map((r) => [r.id, r]));
  const nodeCards = rects.filter((r) => r.role === "NodeCard");
  const cardLabelById = buildCardLabelMap(texts);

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

  // Rule 4: svg-connector-crosses-text (AABB pre-filter before Liang-Barsky)
  const reportedConnText = new Set<string>();
  for (let ci = 0; ci < activeConnectors.length; ci += 1) {
    const conn = activeConnectors[ci]!;
    const connBox = activeConnectorBoxes[ci]!;
    for (const t of texts) {
      if (aabbDisjoint(connBox, t.box)) continue;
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
  for (let ci = 0; ci < activeConnectors.length; ci += 1) {
    const conn = activeConnectors[ci]!;
    const connBox = activeConnectorBoxes[ci]!;
    for (const card of nodeCards) {
      if (aabbDisjoint(connBox, card.box)) continue;
      // Exclude start/end cards (and internal divider lines whose start & end are both inside the card).
      if (pointInBox(conn.startPoint, card.box, 14) || pointInBox(conn.endPoint, card.box, 14)) continue;
      const inset: AABB = {
        x1: card.box.x1 + 6,
        y1: card.box.y1 + 6,
        x2: card.box.x2 - 6,
        y2: card.box.y2 - 6,
      };
      if (inset.x1 >= inset.x2 || inset.y1 >= inset.y2) continue;
      if (aabbDisjoint(connBox, inset)) continue;
      const chord = connectorBoxChordExcludingEndpoints(conn, inset, 14);
      if (chord >= 12) {
        const cardName = formatCardLabel(card, cardLabelById);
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
        const cardName = formatCardLabel(card, cardLabelById);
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
