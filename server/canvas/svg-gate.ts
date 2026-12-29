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
export type { SvgAuditOptions, SvgGateFinding, SvgRule } from "./svg-gate/types";
export { liangBarsky, parseTransform, sampleSvgPath } from "./svg-gate/geometry";
export { parseSvgCoord } from "./svg-gate/css-cascade";
export { estimateTextWidthPx } from "./svg-gate/text-metrics";
export { auditSvgElements } from "./svg-gate/audit";
export {
  auditSvgWithBrowserBBox,
  type BrowserBBoxRect,
  type BrowserSvgAuditOptions,
  type BrowserSvgAuditResult,
  type BrowserSvgEntry,
  type BrowserSvgEvaluationPayload,
  type BrowserSvgEvaluator,
  type BrowserSvgShapeSample,
  type BrowserSvgTextSample,
} from "./svg-gate/browser-bbox";
