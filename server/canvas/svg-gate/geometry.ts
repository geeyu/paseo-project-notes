import { SVGPathData, SVGPathDataParser, type SVGCommand } from "svg-pathdata";
// @ts-expect-error transformation-matrix's root .d.ts declares ambient subpaths (`transformation-matrix/applyToPoint`) that fail Paseo's plugin bundler.
import * as rawTransformationMatrix from "transformation-matrix/build-commonjs/index.js";
import type {
  AABB,
  ConnectorSegment,
  Matrix,
  Matrix2D,
  ParsedConnector,
  Point,
  SampledSubpath,
  TransformationMatrixModule,
  ViewBox,
} from "./types";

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

const _ID = identityMatrix();
export const IDENTITY_MATRIX: Matrix2D = [_ID.a, _ID.b, _ID.c, _ID.d, _ID.e, _ID.f];

// ---- 2D Affine Matrix math (backed by transformation-matrix) -----------------------------

function toTmMatrix(m: Matrix2D): Matrix {
  return { a: m[0], b: m[1], c: m[2], d: m[3], e: m[4], f: m[5] };
}

function fromTmMatrix(m: Matrix): Matrix2D {
  return [m.a, m.b, m.c, m.d, m.e, m.f];
}

export function mulMatrix(m1: Matrix2D, m2: Matrix2D): Matrix2D {
  return fromTmMatrix(compose(toTmMatrix(m1), toTmMatrix(m2)));
}

export function applyPoint(m: Matrix2D, x: number, y: number): Point {
  return applyToPoint(toTmMatrix(m), { x, y });
}

export function transformBox(m: Matrix2D, box: AABB): AABB {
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

export function matrixYScale(m: Matrix2D): number {
  const s = Math.hypot(m[2], m[3]);
  return Number.isFinite(s) && s > 0 ? s : 1;
}

export function parseTransformNumbers(raw: string): number[] {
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

// ---- SVG Path parser & curve sampler (backed by svg-pathdata) ----------------------------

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

export function buildConnector(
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

export function pointInBox(p: Point, box: AABB, pad = 0): boolean {
  return p.x >= box.x1 - pad && p.x <= box.x2 + pad && p.y >= box.y1 - pad && p.y <= box.y2 + pad;
}

export function boxOverlap(a: AABB, b: AABB): { ow: number; oh: number } {
  const ow = Math.min(a.x2, b.x2) - Math.max(a.x1, b.x1);
  const oh = Math.min(a.y2, b.y2) - Math.max(a.y1, b.y1);
  return { ow, oh };
}

export function boxArea(box: AABB): number {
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

export function connectorBoxChordExcludingEndpoints(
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

export function connectorHitsBoxExcludingEndpoints(
  conn: ParsedConnector,
  box: AABB,
  endpointExclusionPx: number,
  minChordPx: number,
): boolean {
  return connectorBoxChordExcludingEndpoints(conn, box, endpointExclusionPx) >= minChordPx;
}

export function parseViewBox(raw: string | undefined): ViewBox | null {
  if (!raw) return null;
  const nums = parseTransformNumbers(raw);
  if (nums.length !== 4) return null;
  const [x, y, w, h] = nums as [number, number, number, number];
  if (w <= 0 || h <= 0) return null;
  return { x, y, w, h };
}
