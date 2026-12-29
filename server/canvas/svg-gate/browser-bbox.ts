import { execFile } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import { access } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir } from "node:os";
import path from "node:path";
import { parse } from "parse5";
import { parseCss, type CssNode } from "../css-ast";
import { auditSvgElements } from "./audit";
import {
  elementLine,
  hasChildNodes,
  hasSvgAncestor,
  isElement,
  isTextNode,
  MAX_FINDINGS_PER_RULE_PER_SVG,
  SKIP_SUBTREE_TAGS,
  type HtmlElement,
  type HtmlNode,
  type SvgAuditOptions,
  type SvgGateFinding,
  type SvgRule,
} from "./types";

const DEFAULT_TIMEOUT_MS = 5_000;
const OVERFLOW_THRESHOLD_PX = 6;
const OVERLAP_MIN_PX = 4;

export interface BrowserBBoxRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface BrowserSvgTextSample {
  svgIndex: number;
  text: string;
  bbox: BrowserBBoxRect;
  line?: number;
  fontSize?: number;
  hasTextLength?: boolean;
  paintOrder?: number;
}

export interface BrowserSvgShapeSample {
  svgIndex: number;
  tag: "rect" | "path" | "circle" | "ellipse" | string;
  bbox: BrowserBBoxRect;
  line?: number;
  paintOrder?: number;
  hasFill?: boolean;
  hasStroke?: boolean;
  isClosed?: boolean;
  isBackdrop?: boolean;
}

export interface BrowserSvgEntry {
  svgIndex: number;
  viewBox?: { x: number; y: number; width: number; height: number } | null;
  texts: BrowserSvgTextSample[];
  shapes: BrowserSvgShapeSample[];
}

export interface BrowserSvgEvaluationPayload {
  svgs: BrowserSvgEntry[];
}

export type BrowserSvgEvaluator = (
  html: string,
  context: { file: string; signal: AbortSignal; timeoutMs: number },
) => Promise<BrowserSvgEvaluationPayload>;

export interface BrowserSvgAuditOptions extends SvgAuditOptions {
  /** Override path to the obscura binary (defaults to `~/.local/bin/obscura`). */
  obscuraBin?: string;
  /** Maximum headless browser evaluation time in milliseconds (default: 5000). */
  timeoutMs?: number;
  /** Optional injected evaluator for deterministic tests or custom headless engines. */
  evaluate?: BrowserSvgEvaluator;
}

export interface BrowserSvgAuditResult {
  mode: "browser-bbox" | "static-fallback";
  findings: SvgGateFinding[];
  staticFindings: SvgGateFinding[];
  browserFindings: SvgGateFinding[];
  fallbackReason?: string;
}

interface ParsedSvgSourceMap {
  elements: HtmlElement[];
  cssAsts: CssNode[];
  svgLineMaps: Array<{
    svgLine: number;
    textLines: number[];
    shapeLines: number[];
  }>;
}

function visibleText(node: HtmlNode): string {
  if (isTextNode(node)) return node.value;
  let out = "";
  if (hasChildNodes(node)) {
    for (const child of node.childNodes) out += visibleText(child);
  }
  return out;
}

function collectElements(root: HtmlNode, out: HtmlElement[]): void {
  if (isElement(root)) out.push(root);
  if (hasChildNodes(root)) {
    for (const child of root.childNodes) collectElements(child, out);
  }
}

function collectSvgSourceLines(svg: HtmlElement): { svgLine: number; textLines: number[]; shapeLines: number[] } {
  const textLines: number[] = [];
  const shapeLines: number[] = [];
  const walk = (node: HtmlElement, isRoot: boolean) => {
    const tag = node.tagName.toLowerCase();
    if (!isRoot && SKIP_SUBTREE_TAGS.has(tag)) return;
    if (!isRoot) {
      if (tag === "text") {
        textLines.push(elementLine(node));
        return;
      }
      if (tag === "rect" || tag === "path" || tag === "circle" || tag === "ellipse") {
        shapeLines.push(elementLine(node));
      }
    }
    if (hasChildNodes(node)) {
      for (const child of node.childNodes) {
        if (isElement(child)) walk(child, false);
      }
    }
  };
  walk(svg, true);
  return { svgLine: elementLine(svg), textLines, shapeLines };
}

function parseHtmlForSvgAudit(html: string): ParsedSvgSourceMap {
  const doc = parse(html, { sourceCodeLocationInfo: true });
  const elements: HtmlElement[] = [];
  collectElements(doc, elements);
  const cssAsts: CssNode[] = [];
  for (const el of elements) {
    if (el.tagName.toLowerCase() !== "style") continue;
    const cssText = visibleText(el).trim();
    if (!cssText) continue;
    try {
      cssAsts.push(parseCss(cssText, { context: "stylesheet", positions: true }));
    } catch {
      // Malformed CSS blocks are skipped during static SVG style extraction.
    }
  }
  const topSvgs = elements.filter((el) => el.tagName.toLowerCase() === "svg" && !hasSvgAncestor(el));
  const svgLineMaps = topSvgs.map(collectSvgSourceLines);
  return { elements, cssAsts, svgLineMaps };
}

function truncateLabel(text: string, maxLen = 32): string {
  const cleaned = text.replace(/\s+/g, " ").trim();
  return cleaned.length <= maxLen ? cleaned : `${cleaned.slice(0, maxLen - 1)}...`;
}

function isPositiveBox(box: BrowserBBoxRect | null | undefined): box is BrowserBBoxRect {
  return Boolean(
    box
    && Number.isFinite(box.x)
    && Number.isFinite(box.y)
    && Number.isFinite(box.width)
    && Number.isFinite(box.height)
    && box.width > 0
    && box.height > 0,
  );
}

function rectArea(box: BrowserBBoxRect): number {
  return Math.max(0, box.width) * Math.max(0, box.height);
}

function rectOverlap(a: BrowserBBoxRect, b: BrowserBBoxRect): { ow: number; oh: number } {
  const ow = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const oh = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  return { ow: Math.max(0, ow), oh: Math.max(0, oh) };
}

function shapeContainsShape(outer: BrowserBBoxRect, inner: BrowserBBoxRect): boolean {
  if (rectArea(outer) <= rectArea(inner) * 1.15) return false;
  const { ow, oh } = rectOverlap(outer, inner);
  if (ow <= 0 || oh <= 0) return false;
  return (ow * oh) / Math.max(1, rectArea(inner)) >= 0.78;
}

function filterContainerShapes(
  shapes: readonly BrowserSvgShapeSample[],
  viewBox: { x: number; y: number; width: number; height: number } | null | undefined,
): BrowserSvgShapeSample[] {
  const valid = shapes.filter((shape) => {
    if (!isPositiveBox(shape.bbox)) return false;
    if (shape.isBackdrop) return false;
    if (shape.tag === "path" && shape.isClosed === false) return false;
    if (shape.hasFill === false && shape.hasStroke === false) return false;
    if (shape.bbox.width < 16 || shape.bbox.height < 12) return false;
    return true;
  });

  const hasViewportBounds = Boolean(viewBox && viewBox.width > 0 && viewBox.height > 0);
  let vbW = viewBox?.width ?? 0;
  let vbH = viewBox?.height ?? 0;
  if (!hasViewportBounds && valid.length >= 2) {
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const s of valid) {
      minX = Math.min(minX, s.bbox.x);
      minY = Math.min(minY, s.bbox.y);
      maxX = Math.max(maxX, s.bbox.x + s.bbox.width);
      maxY = Math.max(maxY, s.bbox.y + s.bbox.height);
    }
    vbW = Math.max(1, maxX - minX);
    vbH = Math.max(1, maxY - minY);
  }
  const vbArea = Math.max(1, vbW * vbH);

  const nonBackdrop = (hasViewportBounds || valid.length >= 2)
    ? valid.filter((shape) => {
        const area = rectArea(shape.bbox);
        const isCanvasBackdrop =
          (shape.bbox.width >= vbW * 0.8 && shape.bbox.height >= vbH * 0.8)
          || area >= vbArea * 0.65;
        return !isCanvasBackdrop;
      })
    : valid;

  return nonBackdrop.filter((shape) => {
    if (shape.bbox.width > 450 && shape.bbox.height > 220) return false;
    const enclosedCount = nonBackdrop.filter((other) => other !== shape && shapeContainsShape(shape.bbox, other.bbox)).length;
    return enclosedCount < 2;
  });
}

function findOwnerShape(
  text: BrowserSvgTextSample,
  containers: readonly BrowserSvgShapeSample[],
): BrowserSvgShapeSample | null {
  const tb = text.bbox;
  const cx = tb.x + tb.width / 2;
  const cy = tb.y + tb.height / 2;
  let best: BrowserSvgShapeSample | null = null;
  for (const shape of containers) {
    if (
      typeof text.paintOrder === "number"
      && typeof shape.paintOrder === "number"
      && text.paintOrder <= shape.paintOrder
    ) {
      continue;
    }
    const sb = shape.bbox;
    const inVert = cy >= sb.y - 2 && cy <= sb.y + sb.height + 2;
    if (!inVert) continue;
    const centerInHoriz = cx >= sb.x - 2 && cx <= sb.x + sb.width + 2;
    const horizOverlap = Math.max(0, Math.min(tb.x + tb.width, sb.x + sb.width) - Math.max(tb.x, sb.x));
    const significantOverlap = horizOverlap >= Math.max(8, Math.min(tb.width, sb.width) * 0.35);
    if (!centerInHoriz && !significantOverlap) continue;
    if (!best || rectArea(sb) < rectArea(best.bbox)) {
      best = shape;
    }
  }
  return best;
}

function analyzeBrowserSvgPayload(
  payload: BrowserSvgEvaluationPayload,
  file: string,
  svgLineMaps: ParsedSvgSourceMap["svgLineMaps"],
): { findings: SvgGateFinding[]; measuredTextCount: number } {
  const findings: SvgGateFinding[] = [];
  let measuredTextCount = 0;

  for (const svg of payload.svgs) {
    const lineMap = svgLineMaps[svg.svgIndex];
    const fallbackLine = lineMap?.svgLine ?? 1;
    const counts = new Map<SvgRule, number>();
    const push = (rule: SvgRule, level: "error" | "warn", line: number, message: string, hint: string) => {
      const count = counts.get(rule) ?? 0;
      if (count >= MAX_FINDINGS_PER_RULE_PER_SVG) return;
      counts.set(rule, count + 1);
      findings.push({ file, line, rule, level, category: "svg", message, hint });
    };

    const measuredTexts = svg.texts
      .map((sample, idx) => ({
        ...sample,
        line: sample.line ?? lineMap?.textLines[idx] ?? fallbackLine,
      }))
      .filter((sample) => isPositiveBox(sample.bbox) && sample.text.trim().length > 0);
    measuredTextCount += measuredTexts.length;

    const containers = filterContainerShapes(
      svg.shapes.map((shape, idx) => ({
        ...shape,
        line: shape.line ?? lineMap?.shapeLines[idx] ?? fallbackLine,
      })),
      svg.viewBox,
    );

    // 1. Real rendered text overflow against enclosing <rect>/<path>/<circle>/<ellipse>
    for (const text of measuredTexts) {
      if (text.hasTextLength) continue;
      const owner = findOwnerShape(text, containers);
      if (!owner) continue;
      const tb = text.bbox;
      const sb = owner.bbox;
      const overflowLeft = Math.max(0, sb.x - tb.x);
      const overflowRight = Math.max(0, tb.x + tb.width - (sb.x + sb.width));
      const overflowTop = Math.max(0, sb.y - tb.y);
      const overflowBottom = Math.max(0, tb.y + tb.height - (sb.y + sb.height));
      const maxOverflow = Math.max(overflowLeft, overflowRight, overflowTop, overflowBottom);
      if (maxOverflow > OVERFLOW_THRESHOLD_PX) {
        const label = truncateLabel(text.text);
        push(
          "svg-text-overflow",
          "error",
          text.line,
          `SVG text "${label}" overflows its <${owner.tag}> container by ${Math.round(maxOverflow)}px via getBBox() (rendered ${Math.round(tb.width)}x${Math.round(tb.height)}px vs container ${Math.round(sb.width)}x${Math.round(sb.height)}px)`,
          `Widen the enclosing <${owner.tag}> by at least ${Math.ceil(maxOverflow * 2 + 12)}px, shorten "${label}", or wrap across <tspan> lines.`,
        );
      }
    }

    // 2. Real rendered text-on-text overlap
    for (let i = 0; i < measuredTexts.length; i += 1) {
      const a = measuredTexts[i]!;
      for (let j = i + 1; j < measuredTexts.length; j += 1) {
        const b = measuredTexts[j]!;
        if (
          a.text.trim() === b.text.trim()
          && Math.abs(a.bbox.x - b.bbox.x) <= 4
          && Math.abs(a.bbox.y - b.bbox.y) <= 4
        ) {
          continue;
        }
        const { ow, oh } = rectOverlap(a.bbox, b.bbox);
        const minH = Math.min(a.bbox.height, b.bbox.height);
        if (ow >= OVERLAP_MIN_PX && oh >= Math.max(OVERLAP_MIN_PX, minH * 0.35)) {
          const labelA = truncateLabel(a.text);
          const labelB = truncateLabel(b.text);
          push(
            "svg-label-overlap",
            "error",
            b.line,
            `SVG text "${labelA}" (L${a.line}) overlaps "${labelB}" (L${b.line}) by ${Math.round(ow)}x${Math.round(oh)}px via getBBox()`,
            `Separate "${labelA}" and "${labelB}" vertically by at least 1.35x font-size or widen horizontal label spacing.`,
          );
        }
      }
    }
  }

  return { findings, measuredTextCount };
}

function extractQuotedLabels(message: string): string[] {
  const out: string[] = [];
  for (const match of message.matchAll(/"([^"]+)"/g)) {
    if (match[1]) out.push(match[1].trim().toLowerCase());
  }
  return out;
}

function mergeSvgFindings(
  staticFindings: readonly SvgGateFinding[],
  browserFindings: readonly SvgGateFinding[],
): SvgGateFinding[] {
  const merged = [...staticFindings];
  for (const candidate of browserFindings) {
    const candidateLabels = extractQuotedLabels(candidate.message);
    const duplicate = merged.some((existing) => {
      if (existing.rule !== candidate.rule) return false;
      if (existing.line === candidate.line) return true;
      if (candidateLabels.length === 0) return false;
      const existingLabels = extractQuotedLabels(existing.message);
      return candidateLabels.every((label) => existingLabels.includes(label));
    });
    if (!duplicate) merged.push(candidate);
  }
  return merged;
}

const OBSCURA_BBOX_SCRIPT = `(() => {
  const skipTags = new Set(["defs","clippath","mask","pattern","marker","symbol","lineargradient","radialgradient","filter","title","desc","metadata","script","style"]);
  const toSvgBox = (svg, el) => {
    const b = el.getBBox();
    if (!b || !Number.isFinite(b.width) || !Number.isFinite(b.height)) return null;
    try {
      const ctm = el.getCTM && el.getCTM();
      const rootCtm = svg.getCTM && svg.getCTM();
      if (ctm && rootCtm && typeof rootCtm.inverse === "function" && typeof svg.createSVGPoint === "function") {
        const m = rootCtm.inverse().multiply(ctm);
        const pts = [
          [b.x, b.y],
          [b.x + b.width, b.y],
          [b.x, b.y + b.height],
          [b.x + b.width, b.y + b.height],
        ].map(([x, y]) => {
          const p = svg.createSVGPoint();
          p.x = x; p.y = y;
          return p.matrixTransform(m);
        });
        const xs = pts.map((p) => p.x);
        const ys = pts.map((p) => p.y);
        return {
          x: Math.min(...xs),
          y: Math.min(...ys),
          width: Math.max(...xs) - Math.min(...xs),
          height: Math.max(...ys) - Math.min(...ys),
        };
      }
    } catch {}
    return { x: b.x, y: b.y, width: b.width, height: b.height };
  };
  const topSvgs = Array.from(document.querySelectorAll("svg")).filter((el) => !el.parentElement || !el.parentElement.closest("svg"));
  const svgs = topSvgs.map((svg, svgIndex) => {
    const vbAttr = svg.getAttribute("viewBox");
    let viewBox = null;
    if (vbAttr) {
      const parts = vbAttr.trim().split(/[\\s,]+/).map(Number);
      if (parts.length === 4 && parts.every(Number.isFinite) && parts[2] > 0 && parts[3] > 0) {
        viewBox = { x: parts[0], y: parts[1], width: parts[2], height: parts[3] };
      }
    }
    const texts = [];
    const shapes = [];
    let paintOrder = 0;
    const walk = (node) => {
      for (const child of Array.from(node.children || [])) {
        const tag = String(child.tagName || "").toLowerCase();
        if (skipTags.has(tag)) continue;
        const cs = typeof getComputedStyle === "function" ? getComputedStyle(child) : null;
        if (cs && (cs.display === "none" || cs.visibility === "hidden" || Number(cs.opacity) <= 0)) continue;
        if (tag === "text") {
          paintOrder += 1;
          const bbox = typeof child.getBBox === "function" ? toSvgBox(svg, child) : null;
          if (bbox) {
            texts.push({
              svgIndex,
              text: String(child.textContent || "").replace(/\\s+/g, " ").trim(),
              bbox,
              fontSize: cs ? parseFloat(cs.fontSize) || undefined : undefined,
              hasTextLength: child.hasAttribute("textLength"),
              paintOrder,
            });
          }
          continue;
        }
        if (tag === "rect" || tag === "path" || tag === "circle" || tag === "ellipse") {
          paintOrder += 1;
          const bbox = typeof child.getBBox === "function" ? toSvgBox(svg, child) : null;
          if (bbox) {
            const fill = (cs && cs.fill) || child.getAttribute("fill") || "";
            const stroke = (cs && cs.stroke) || child.getAttribute("stroke") || "";
            const dAttr = tag === "path" ? String(child.getAttribute("d") || "") : "";
            shapes.push({
              svgIndex,
              tag,
              bbox,
              paintOrder,
              hasFill: fill !== "none" && fill !== "transparent",
              hasStroke: stroke !== "" && stroke !== "none" && stroke !== "transparent",
              isClosed: tag === "path" ? /[zZ]\\s*$/.test(dAttr.trim()) : true,
            });
          }
        }
        walk(child);
      }
    };
    walk(svg);
    return { svgIndex, viewBox, texts, shapes };
  });
  return JSON.stringify({ svgs });
})()`;

function runExecFile(
  binPath: string,
  args: readonly string[],
  signal: AbortSignal,
): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      binPath,
      [...args],
      { encoding: "utf8", maxBuffer: 4 * 1024 * 1024, signal },
      (error, stdout) => {
        if (error) reject(error);
        else resolve(stdout);
      },
    );
  });
}

export const BROWSER_BBOX_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; script-src 'none'; connect-src 'none'; frame-src 'none'";

async function evaluateWithObscura(
  binPath: string,
  html: string,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<BrowserSvgEvaluationPayload> {
  const server = createServer((_req, res) => {
    res.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": BROWSER_BBOX_CSP,
      connection: "close",
    });
    res.end(html);
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", reject);
      resolve();
    });
  });

  try {
    const addr = server.address() as AddressInfo | null;
    if (!addr || typeof addr.port !== "number") {
      throw new Error("Failed to bind local evaluation server");
    }
    const timeoutSeconds = String(Math.max(1, Math.ceil(timeoutMs / 1000)));
    const stdout = await runExecFile(
      binPath,
      [
        "fetch",
        "--quiet",
        "--allow-private-network",
        "--timeout",
        timeoutSeconds,
        "-e",
        OBSCURA_BBOX_SCRIPT,
        `http://127.0.0.1:${addr.port}/`,
      ],
      signal,
    );
    const trimmed = stdout.trim();
    const parsed: unknown = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== "object" || !Array.isArray((parsed as { svgs?: unknown }).svgs)) {
      throw new Error("Invalid browser bbox payload");
    }
    return parsed as BrowserSvgEvaluationPayload;
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  }
}

function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(signal.reason ?? new Error("Browser bbox audit aborted"));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new Error("Browser bbox audit timed out"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

function classifyFallbackReason(error: unknown, signal: AbortSignal): string {
  if (signal.aborted) return "timeout";
  if (error instanceof Error) {
    if (error.name === "TimeoutError" || error.name === "AbortError" || /timed?\s*out|aborted/i.test(error.message)) {
      return "timeout";
    }
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "obscura-unavailable";
  }
  return "evaluation-failed";
}

/**
 * Optional headless-browser `getBBox()` SVG audit tier.
 * - Zero overhead for the default static audit path (only invoked when explicitly called).
 * - Uses local `~/.local/bin/obscura` (or an injected `options.evaluate`) to measure real rendered
 *   `<text>` and `<rect>`/`<path>` bounding boxes and catch overflows/overlaps missed by static metrics.
 * - Silently falls back to static `auditSvgElements()` with `mode: "static-fallback"` whenever `obscura`
 *   is missing, times out (default 5s via `AbortSignal.timeout`), or returns unmeasured zero bboxes.
 */
export async function auditSvgWithBrowserBBox(
  html: string,
  file: string,
  options: BrowserSvgAuditOptions = {},
): Promise<BrowserSvgAuditResult> {
  const { elements, cssAsts, svgLineMaps } = parseHtmlForSvgAudit(html);
  const staticFindings = auditSvgElements(elements, cssAsts, file, options);

  if (svgLineMaps.length === 0) {
    return {
      mode: "static-fallback",
      findings: staticFindings,
      staticFindings,
      browserFindings: [],
      fallbackReason: "no-svg",
    };
  }

  const timeoutMs = Math.max(1, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const signal = AbortSignal.timeout(timeoutMs);

  try {
    let payload: BrowserSvgEvaluationPayload;
    if (options.evaluate) {
      payload = await raceWithAbort(options.evaluate(html, { file, signal, timeoutMs }), signal);
    } else {
      const binPath = options.obscuraBin ?? path.join(homedir(), ".local", "bin", "obscura");
      try {
        await access(binPath, fsConstants.X_OK);
      } catch {
        return {
          mode: "static-fallback",
          findings: staticFindings,
          staticFindings,
          browserFindings: [],
          fallbackReason: "obscura-unavailable",
        };
      }
      payload = await raceWithAbort(evaluateWithObscura(binPath, html, signal, timeoutMs), signal);
    }

    const totalTextsInPayload = payload.svgs.reduce((sum, entry) => sum + entry.texts.length, 0);
    const { findings: browserFindings, measuredTextCount } = analyzeBrowserSvgPayload(payload, file, svgLineMaps);

    // If the headless engine returned stubbed 0x0 bboxes for every <text>, fall back cleanly to static mode.
    if (totalTextsInPayload > 0 && measuredTextCount === 0) {
      return {
        mode: "static-fallback",
        findings: staticFindings,
        staticFindings,
        browserFindings: [],
        fallbackReason: "unmeasured-bbox",
      };
    }

    const findings = mergeSvgFindings(staticFindings, browserFindings);
    return {
      mode: "browser-bbox",
      findings,
      staticFindings,
      browserFindings,
    };
  } catch (error) {
    return {
      mode: "static-fallback",
      findings: staticFindings,
      staticFindings,
      browserFindings: [],
      fallbackReason: classifyFallbackReason(error, signal),
    };
  }
}
