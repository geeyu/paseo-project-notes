import { getStroke, type StrokeOptions } from "perfect-freehand";

/**
 * Presentation Laser Pointer & ephemeral Freehand Ink overlay powered by `perfect-freehand`.
 * Attaches a DPR-scaled transparent <canvas> over any viewport (Whiteboard, Demo stage, or Offline Share):
 * - "off": pointer-events: none (zero interference with underlying artboards/panning)
 * - "laser": glowing crimson laser dot + smooth fading trail (~880ms decay)
 * - "pen" / "highlighter": smooth variable-width `perfect-freehand` strokes with undo & clear
 */

export type PresentationInkTool = "off" | "laser" | "pen" | "highlighter";

export interface InkStrokePoint {
  x: number;
  y: number;
  pressure?: number;
}

export interface InkStroke {
  tool: "pen" | "highlighter";
  color: string;
  width: number;
  points: InkStrokePoint[];
  /** True when captured from a stylus supplying real pressure values. */
  realPressure?: boolean;
  /** Cached polygon outline for finalized strokes so RAF frames skip re-tessellation. */
  outline?: number[][];
}

interface LaserPoint {
  x: number;
  y: number;
  t: number;
}

export interface PresentationInkController {
  getTool(): PresentationInkTool;
  setTool(tool: PresentationInkTool): void;
  getColor(): string;
  setColor(color: string): void;
  undo(): void;
  clear(): void;
  hasStrokes(): boolean;
  destroy(): void;
}

export const INK_PALETTE = ["#ef4444", "#f59e0b", "#2563eb", "#16a34a"] as const;

function strokeOptionsFor(stroke: Pick<InkStroke, "tool" | "width" | "realPressure">, last: boolean): StrokeOptions {
  if (stroke.tool === "highlighter") {
    return {
      size: stroke.width,
      thinning: 0,
      smoothing: 0.5,
      streamline: 0.5,
      simulatePressure: false,
      start: { cap: true, taper: 0 },
      end: { cap: true, taper: 0 },
      last,
    };
  }
  return {
    size: stroke.width * 1.9,
    thinning: 0.55,
    smoothing: 0.55,
    streamline: 0.5,
    simulatePressure: !stroke.realPressure,
    last,
  };
}

/** Computes a smooth closed polygon outline for an ink stroke using `perfect-freehand`. */
export function buildInkOutline(stroke: InkStroke, last = true): number[][] {
  if (stroke.points.length === 0) return [];
  return getStroke(stroke.points, strokeOptionsFor(stroke, last));
}

/** Converts a `perfect-freehand` polygon outline into a smooth closed SVG path string. */
export function getSvgPathFromStroke(outline: ReadonlyArray<ReadonlyArray<number>>): string {
  const len = outline.length;
  if (len === 0) return "";
  if (len < 3) {
    const first = outline[0]!;
    return `M ${first[0]!.toFixed(2)} ${first[1]!.toFixed(2)} Z`;
  }
  const parts: string[] = [];
  const first = outline[0]!;
  const second = outline[1]!;
  parts.push(`M ${first[0]!.toFixed(2)} ${first[1]!.toFixed(2)} Q`);
  for (let i = 0; i < len; i += 1) {
    const cur = outline[i]!;
    const next = outline[(i + 1) % len]!;
    const mx = ((cur[0]! + next[0]!) / 2).toFixed(2);
    const my = ((cur[1]! + next[1]!) / 2).toFixed(2);
    parts.push(`${cur[0]!.toFixed(2)} ${cur[1]!.toFixed(2)} ${mx} ${my}`);
  }
  // Ensure closed continuity back to the first control midpoint.
  const midFirstX = ((first[0]! + second[0]!) / 2).toFixed(2);
  const midFirstY = ((first[1]! + second[1]!) / 2).toFixed(2);
  parts.push(`${first[0]!.toFixed(2)} ${first[1]!.toFixed(2)} ${midFirstX} ${midFirstY} Z`);
  return parts.join(" ");
}

/** Convenience helper returning both the outline polygon and SVG path for an `InkStroke`. */
export function buildInkSvgPath(stroke: InkStroke, last = true): string {
  return getSvgPathFromStroke(buildInkOutline(stroke, last));
}

function fillStrokeOutline(ctx: CanvasRenderingContext2D, outline: ReadonlyArray<ReadonlyArray<number>>): void {
  const len = outline.length;
  if (len === 0) return;
  ctx.beginPath();
  if (len < 3) {
    const pt = outline[0]!;
    ctx.arc(pt[0]!, pt[1]!, 1.5, 0, Math.PI * 2);
    ctx.fill();
    return;
  }
  const first = outline[0]!;
  const last = outline[len - 1]!;
  ctx.moveTo((last[0]! + first[0]!) / 2, (last[1]! + first[1]!) / 2);
  for (let i = 0; i < len; i += 1) {
    const cur = outline[i]!;
    const next = outline[(i + 1) % len]!;
    ctx.quadraticCurveTo(cur[0]!, cur[1]!, (cur[0]! + next[0]!) / 2, (cur[1]! + next[1]!) / 2);
  }
  ctx.closePath();
  ctx.fill();
}

export function createPresentationInk(
  viewport: HTMLElement,
  doc: Document,
  options: { onChange?: (state: { tool: PresentationInkTool; color: string; strokeCount: number }) => void } = {},
): PresentationInkController {
  const win = doc.defaultView;
  const canvas = doc.createElement("canvas");
  canvas.className = "dc-ink-canvas";
  canvas.style.position = "absolute";
  canvas.style.inset = "0";
  canvas.style.width = "100%";
  canvas.style.height = "100%";
  canvas.style.pointerEvents = "none";
  canvas.style.zIndex = "45";
  canvas.style.touchAction = "none";
  viewport.append(canvas);

  const ctx = canvas.getContext("2d");
  const cacheCanvas = doc.createElement("canvas");
  const cacheCtx = cacheCanvas.getContext("2d");
  let tool: PresentationInkTool = "off";
  let color: string = INK_PALETTE[0];
  let strokes: InkStroke[] = [];
  let activeStroke: InkStroke | null = null;
  let laserTrail: LaserPoint[] = [];
  let laserCursor: { x: number; y: number; down: boolean } | null = null;
  let rafId = 0;
  let width = 0;
  let height = 0;
  let dpr = 1;
  let canvasRect = { left: 0, top: 0, width: 0, height: 0 };

  const notify = () => {
    options.onChange?.({ tool, color, strokeCount: strokes.length });
  };

  function refreshCanvasRect(): void {
    const rect = viewport.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) {
      canvasRect = { left: rect.left, top: rect.top, width: rect.width, height: rect.height };
    }
  }

  function rebuildCache(): void {
    if (!cacheCtx) return;
    cacheCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
    cacheCtx.clearRect(0, 0, width, height);
    for (const s of strokes) drawStroke(cacheCtx, s, true);
  }

  function resize(): void {
    const rect = viewport.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    canvasRect = { left: rect.left, top: rect.top, width: rect.width, height: rect.height };
    const nextW = Math.max(1, Math.round(rect.width));
    const nextH = Math.max(1, Math.round(rect.height));
    const nextDpr = Math.min(2, win?.devicePixelRatio || 1);
    if (nextW === width && nextH === height && nextDpr === dpr) return;
    width = nextW;
    height = nextH;
    dpr = nextDpr;
    const pixelW = Math.round(width * dpr);
    const pixelH = Math.round(height * dpr);
    canvas.width = pixelW;
    canvas.height = pixelH;
    cacheCanvas.width = pixelW;
    cacheCanvas.height = pixelH;
    rebuildCache();
    draw();
  }

  function drawStroke(c: CanvasRenderingContext2D, s: InkStroke, finalized: boolean): void {
    if (s.points.length === 0) return;
    const outline = finalized && s.outline ? s.outline : buildInkOutline(s, finalized);
    if (outline.length === 0) return;
    c.save();
    c.fillStyle = s.color;
    c.globalAlpha = s.tool === "highlighter" ? 0.34 : 0.94;
    fillStrokeOutline(c, outline);
    c.restore();
  }

  function draw(): void {
    rafId = 0;
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);

    if (strokes.length > 0) {
      if (cacheCtx && cacheCanvas.width > 0 && cacheCanvas.height > 0) {
        ctx.drawImage(cacheCanvas, 0, 0, width, height);
      } else {
        for (const s of strokes) drawStroke(ctx, s, true);
      }
    }
    if (activeStroke) drawStroke(ctx, activeStroke, false);

    const now = performance.now();
    const ttl = 880;
    laserTrail = laserTrail.filter((pt) => now - pt.t < ttl);

    if (laserTrail.length > 1) {
      ctx.save();
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      for (let i = 1; i < laserTrail.length; i += 1) {
        const prev = laserTrail[i - 1]!;
        const cur = laserTrail[i]!;
        const life = Math.max(0, 1 - (now - cur.t) / ttl);
        // Outer soft glow
        ctx.strokeStyle = `rgba(239, 68, 68, ${(life * 0.32).toFixed(3)})`;
        ctx.lineWidth = Math.max(2, life * 12);
        ctx.beginPath();
        ctx.moveTo(prev.x, prev.y);
        ctx.lineTo(cur.x, cur.y);
        ctx.stroke();
        // Crisp hot core
        ctx.strokeStyle = `rgba(254, 226, 226, ${(life * 0.92).toFixed(3)})`;
        ctx.lineWidth = Math.max(1, life * 3.6);
        ctx.beginPath();
        ctx.moveTo(prev.x, prev.y);
        ctx.lineTo(cur.x, cur.y);
        ctx.stroke();
      }
      ctx.restore();
    }

    if (tool === "laser" && laserCursor) {
      ctx.save();
      const radius = laserCursor.down ? 8 : 6;
      const grad = ctx.createRadialGradient(laserCursor.x, laserCursor.y, 1, laserCursor.x, laserCursor.y, radius * 2.8);
      grad.addColorStop(0, "rgba(255, 255, 255, 0.98)");
      grad.addColorStop(0.28, "rgba(239, 68, 68, 0.95)");
      grad.addColorStop(0.6, "rgba(239, 68, 68, 0.32)");
      grad.addColorStop(1, "rgba(239, 68, 68, 0)");
      ctx.fillStyle = grad;
      ctx.beginPath();
      ctx.arc(laserCursor.x, laserCursor.y, radius * 2.8, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }

    if (laserTrail.length > 0 && win) {
      rafId = win.requestAnimationFrame(draw);
    } else {
      rafId = 0;
    }
  }

  function scheduleLoop(): void {
    if (rafId) return;
    if (win && typeof win.requestAnimationFrame === "function") {
      rafId = win.requestAnimationFrame(draw);
    } else {
      draw();
    }
  }

  function pointOf(ev: PointerEvent): InkStrokePoint {
    if (canvasRect.width <= 0 || canvasRect.height <= 0) refreshCanvasRect();
    return {
      x: ev.clientX - canvasRect.left,
      y: ev.clientY - canvasRect.top,
      pressure: ev.pressure > 0 ? ev.pressure : 0.5,
    };
  }

  function onPointerDown(ev: PointerEvent): void {
    if (tool === "off" || ev.button !== 0) return;
    ev.preventDefault();
    ev.stopPropagation();
    refreshCanvasRect();
    const pt = pointOf(ev);
    if (tool === "laser") {
      laserCursor = { x: pt.x, y: pt.y, down: true };
      laserTrail.push({ x: pt.x, y: pt.y, t: performance.now() });
      scheduleLoop();
      return;
    }
    try { canvas.setPointerCapture(ev.pointerId); } catch { /* ignore */ }
    activeStroke = {
      tool,
      color,
      width: tool === "highlighter" ? 16 : 3.2,
      points: [pt],
      realPressure: ev.pointerType === "pen" && ev.pressure > 0 && ev.pressure !== 0.5,
    };
    scheduleLoop();
  }

  function onPointerMove(ev: PointerEvent): void {
    if (tool === "off") return;
    const pt = pointOf(ev);
    if (tool === "laser") {
      laserCursor = { x: pt.x, y: pt.y, down: (ev.buttons & 1) === 1 };
      const last = laserTrail[laserTrail.length - 1];
      if (!last || Math.hypot(pt.x - last.x, pt.y - last.y) >= 2.5) {
        laserTrail.push({ x: pt.x, y: pt.y, t: performance.now() });
      }
      scheduleLoop();
      return;
    }
    if (!activeStroke) return;
    const last = activeStroke.points[activeStroke.points.length - 1];
    if (!last || Math.hypot(pt.x - last.x, pt.y - last.y) >= 1.5) {
      activeStroke.points.push(pt);
      scheduleLoop();
    }
  }

  function onPointerUp(ev: PointerEvent): void {
    if (tool === "laser") {
      if (laserCursor) laserCursor.down = false;
      scheduleLoop();
      return;
    }
    if (!activeStroke) return;
    try { canvas.releasePointerCapture(ev.pointerId); } catch { /* ignore */ }
    const finished = activeStroke;
    finished.outline = buildInkOutline(finished, true);
    strokes.push(finished);
    activeStroke = null;
    if (cacheCtx) {
      cacheCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
      drawStroke(cacheCtx, finished, true);
    }
    scheduleLoop();
    notify();
  }

  function onPointerLeave(): void {
    if (tool === "laser") {
      laserCursor = null;
      scheduleLoop();
    }
  }

  canvas.addEventListener("pointerdown", onPointerDown);
  canvas.addEventListener("pointermove", onPointerMove);
  canvas.addEventListener("pointerup", onPointerUp);
  canvas.addEventListener("pointercancel", onPointerUp);
  canvas.addEventListener("pointerleave", onPointerLeave);

  const ro = win && "ResizeObserver" in win ? new win.ResizeObserver(resize) : null;
  ro?.observe(viewport);
  resize();

  return {
    getTool: () => tool,
    setTool(next: PresentationInkTool) {
      tool = next;
      activeStroke = null;
      if (tool !== "laser") laserCursor = null;
      canvas.style.pointerEvents = tool === "off" ? "none" : "auto";
      canvas.style.cursor = tool === "laser" ? "none" : tool === "off" ? "default" : "crosshair";
      draw();
      notify();
    },
    getColor: () => color,
    setColor(next: string) {
      color = next;
      notify();
    },
    undo() {
      if (strokes.length === 0) return;
      strokes = strokes.slice(0, -1);
      rebuildCache();
      draw();
      notify();
    },
    clear() {
      if (strokes.length === 0 && laserTrail.length === 0) return;
      strokes = [];
      activeStroke = null;
      laserTrail = [];
      rebuildCache();
      draw();
      notify();
    },
    hasStrokes: () => strokes.length > 0,
    destroy() {
      if (rafId && win) win.cancelAnimationFrame(rafId);
      ro?.disconnect();
      canvas.removeEventListener("pointerdown", onPointerDown);
      canvas.removeEventListener("pointermove", onPointerMove);
      canvas.removeEventListener("pointerup", onPointerUp);
      canvas.removeEventListener("pointercancel", onPointerUp);
      canvas.removeEventListener("pointerleave", onPointerLeave);
      cacheCanvas.width = 0;
      cacheCanvas.height = 0;
      canvas.remove();
    },
  };
}
