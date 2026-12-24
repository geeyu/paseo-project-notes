/**
 * Zero-dependency presentation Laser Pointer & ephemeral Drawing Ink overlay.
 * Attaches a DPR-scaled transparent <canvas> over any viewport (Whiteboard or Demo stage):
 * - "off": pointer-events: none (zero interference with underlying artboards/panning)
 * - "laser": glowing crimson laser dot + smooth fading trail (~900ms decay)
 * - "pen" / "highlighter": smooth ephemeral freehand strokes with undo & clear
 */

export type PresentationInkTool = "off" | "laser" | "pen" | "highlighter";

export interface InkStroke {
  tool: "pen" | "highlighter";
  color: string;
  width: number;
  points: Array<{ x: number; y: number }>;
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

  const notify = () => {
    options.onChange?.({ tool, color, strokeCount: strokes.length });
  };

  function resize(): void {
    const rect = viewport.getBoundingClientRect();
    const nextW = Math.max(1, Math.round(rect.width));
    const nextH = Math.max(1, Math.round(rect.height));
    const nextDpr = Math.min(2, win?.devicePixelRatio || 1);
    if (nextW === width && nextH === height && nextDpr === dpr) return;
    width = nextW;
    height = nextH;
    dpr = nextDpr;
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
    draw();
  }

  function drawStroke(c: CanvasRenderingContext2D, s: InkStroke): void {
    if (s.points.length === 0) return;
    c.save();
    c.lineCap = "round";
    c.lineJoin = "round";
    c.strokeStyle = s.color;
    c.lineWidth = s.width;
    c.globalAlpha = s.tool === "highlighter" ? 0.34 : 0.94;
    c.beginPath();
    const first = s.points[0]!;
    c.moveTo(first.x, first.y);
    if (s.points.length === 1) {
      c.lineTo(first.x + 0.1, first.y + 0.1);
    } else {
      for (let i = 1; i < s.points.length - 1; i += 1) {
        const cur = s.points[i]!;
        const next = s.points[i + 1]!;
        c.quadraticCurveTo(cur.x, cur.y, (cur.x + next.x) / 2, (cur.y + next.y) / 2);
      }
      const last = s.points[s.points.length - 1]!;
      c.lineTo(last.x, last.y);
    }
    c.stroke();
    c.restore();
  }

  function draw(): void {
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);

    for (const s of strokes) drawStroke(ctx, s);
    if (activeStroke) drawStroke(ctx, activeStroke);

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
    if (!rafId && win) rafId = win.requestAnimationFrame(draw);
  }

  function pointOf(ev: PointerEvent): { x: number; y: number } {
    const rect = canvas.getBoundingClientRect();
    return { x: ev.clientX - rect.left, y: ev.clientY - rect.top };
  }

  function onPointerDown(ev: PointerEvent): void {
    if (tool === "off" || ev.button !== 0) return;
    ev.preventDefault();
    ev.stopPropagation();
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
    };
    draw();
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
    if (!last || Math.hypot(pt.x - last.x, pt.y - last.y) >= 2) {
      activeStroke.points.push(pt);
      draw();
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
    strokes.push(activeStroke);
    activeStroke = null;
    draw();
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
      draw();
      notify();
    },
    clear() {
      if (strokes.length === 0 && laserTrail.length === 0) return;
      strokes = [];
      activeStroke = null;
      laserTrail = [];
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
      canvas.remove();
    },
  };
}
