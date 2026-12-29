import type { Board } from "./canvas-dom";
import type { View } from "./layout";

const SVG_NS = "http://www.w3.org/2000/svg";
export const MINIMAP_WIDTH = 176;
export const MINIMAP_HEIGHT = 112;
const PAD = 8;

/** Inline Lucide-compatible map icon SVG so canvas.ts needs no changes to icons.ts. */
export const MINIMAP_ICON_SVG =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
  '<polygon points="3 6 9 3 15 6 21 3 21 18 15 21 9 18 3 21"/>' +
  '<line x1="9" x2="9" y1="3" y2="18"/><line x1="15" x2="15" y1="6" y2="21"/>' +
  "</svg>";

export interface CanvasMinimapDeps {
  doc: Document;
  boards: Map<string, Board>;
  getView(): View;
  viewportSize(): { width: number; height: number };
  setView(next: View, byUser: boolean): void;
  ariaLabel: string;
}

export interface CanvasMinimapController {
  element: HTMLDivElement;
  isOpen(): boolean;
  setOpen(open: boolean): void;
  toggle(force?: boolean): boolean;
  /** Updates pooled artboard `<rect>` nodes and projection (call on layout or board add/remove). */
  renderBoards(): void;
  /** Updates only the viewport indicator `<rect>` (4 attributes; zero `<rect>` DOM rebuilds). */
  renderViewport(): void;
  /** Convenience full refresh (`renderBoards` + `renderViewport`). */
  render(): void;
  destroy(): void;
}

interface Projection {
  minX: number;
  minY: number;
  scale: number;
  offsetX: number;
  offsetY: number;
}

export function createCanvasMinimap(deps: CanvasMinimapDeps): CanvasMinimapController {
  const { doc, boards } = deps;

  const element = doc.createElement("div");
  element.className = "dc-minimap";
  element.dataset.testid = "design-canvas-minimap";
  element.setAttribute("role", "region");
  element.setAttribute("aria-label", deps.ariaLabel);

  const svg = doc.createElementNS(SVG_NS, "svg");
  svg.setAttribute("class", "dc-minimap-svg");
  svg.setAttribute("viewBox", `0 0 ${MINIMAP_WIDTH} ${MINIMAP_HEIGHT}`);
  svg.setAttribute("width", String(MINIMAP_WIDTH));
  svg.setAttribute("height", String(MINIMAP_HEIGHT));

  const boardsLayer = doc.createElementNS(SVG_NS, "g");
  boardsLayer.setAttribute("class", "dc-minimap-boards");
  const viewportRect = doc.createElementNS(SVG_NS, "rect");
  viewportRect.setAttribute("class", "dc-minimap-viewport");
  viewportRect.setAttribute("rx", "2");
  svg.append(boardsLayer, viewportRect);
  element.append(svg);

  let open = true;
  let draggingPointer: number | null = null;
  let dragSvgRect: DOMRect | null = null;
  let lastProjection: Projection | null = null;
  const boardRects = new Map<string, SVGRectElement>();

  function computeProjection(): Projection | null {
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let count = 0;
    for (const board of boards.values()) {
      const r = board.placed;
      if (!r) continue;
      count += 1;
      if (r.x < minX) minX = r.x;
      if (r.y < minY) minY = r.y;
      if (r.x + r.width > maxX) maxX = r.x + r.width;
      if (r.y + r.height > maxY) maxY = r.y + r.height;
    }
    if (count === 0) return null;

    // Give a small breathing margin around content so panning near edges keeps a stable projection.
    const padX = Math.max(120, (maxX - minX) * 0.08);
    const padY = Math.max(90, (maxY - minY) * 0.08);
    minX -= padX;
    minY -= padY;
    maxX += padX;
    maxY += padY;

    const spanW = Math.max(1, maxX - minX);
    const spanH = Math.max(1, maxY - minY);
    const availW = MINIMAP_WIDTH - PAD * 2;
    const availH = MINIMAP_HEIGHT - PAD * 2;
    const scale = Math.min(availW / spanW, availH / spanH);
    const offsetX = PAD + (availW - spanW * scale) / 2;
    const offsetY = PAD + (availH - spanH * scale) / 2;
    return { minX, minY, scale, offsetX, offsetY };
  }

  function renderBoards(): void {
    const proj = computeProjection();
    lastProjection = proj;
    if (!open || !proj) {
      element.hidden = true;
      return;
    }
    element.hidden = false;

    // Remove rects for deleted/unplaced boards without touching surviving nodes.
    for (const [id, rect] of boardRects) {
      const board = boards.get(id);
      if (!board?.placed) {
        rect.remove();
        boardRects.delete(id);
      }
    }

    for (const [id, board] of boards) {
      const placed = board.placed;
      if (!placed) continue;
      let rect = boardRects.get(id);
      if (!rect) {
        rect = doc.createElementNS(SVG_NS, "rect");
        rect.setAttribute("class", "dc-minimap-board");
        rect.setAttribute("rx", "1.5");
        boardsLayer.append(rect);
        boardRects.set(id, rect);
      }
      const x = proj.offsetX + (placed.x - proj.minX) * proj.scale;
      const y = proj.offsetY + (placed.y - proj.minY) * proj.scale;
      const w = Math.max(3, placed.width * proj.scale);
      const h = Math.max(3, placed.height * proj.scale);
      rect.setAttribute("x", x.toFixed(1));
      rect.setAttribute("y", y.toFixed(1));
      rect.setAttribute("width", w.toFixed(1));
      rect.setAttribute("height", h.toFixed(1));
      const active = board.wrap.classList.contains("dc-focus") || board.wrap.classList.contains("dc-story-active");
      rect.classList.toggle("dc-active", active);
    }
  }

  function renderViewport(): void {
    if (!open) {
      element.hidden = true;
      return;
    }
    if (!lastProjection) {
      renderBoards();
    }
    const proj = lastProjection;
    if (!proj) {
      element.hidden = true;
      return;
    }
    element.hidden = false;

    const view = deps.getView();
    const { width: vpW, height: vpH } = deps.viewportSize();
    if (vpW > 0 && vpH > 0 && view.zoom > 0) {
      const wx = -view.x / view.zoom;
      const wy = -view.y / view.zoom;
      const ww = vpW / view.zoom;
      const wh = vpH / view.zoom;
      const vx = proj.offsetX + (wx - proj.minX) * proj.scale;
      const vy = proj.offsetY + (wy - proj.minY) * proj.scale;
      const vw = Math.max(8, ww * proj.scale);
      const vh = Math.max(6, wh * proj.scale);
      const clampedX = Math.max(1, Math.min(MINIMAP_WIDTH - 9, vx));
      const clampedY = Math.max(1, Math.min(MINIMAP_HEIGHT - 7, vy));
      const clampedW = Math.min(MINIMAP_WIDTH - clampedX - 1, vw);
      const clampedH = Math.min(MINIMAP_HEIGHT - clampedY - 1, vh);
      viewportRect.setAttribute("x", clampedX.toFixed(1));
      viewportRect.setAttribute("y", clampedY.toFixed(1));
      viewportRect.setAttribute("width", Math.max(6, clampedW).toFixed(1));
      viewportRect.setAttribute("height", Math.max(5, clampedH).toFixed(1));
      if (viewportRect.style.display !== "block") viewportRect.style.display = "block";
    } else if (viewportRect.style.display !== "none") {
      viewportRect.style.display = "none";
    }
  }

  function render(): void {
    renderBoards();
    renderViewport();
  }

  function panToClientPoint(clientX: number, clientY: number): void {
    const proj = lastProjection ?? computeProjection();
    if (!proj) return;
    const rect = dragSvgRect ?? svg.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const mx = ((clientX - rect.left) / rect.width) * MINIMAP_WIDTH;
    const my = ((clientY - rect.top) / rect.height) * MINIMAP_HEIGHT;
    const worldX = proj.minX + (mx - proj.offsetX) / proj.scale;
    const worldY = proj.minY + (my - proj.offsetY) / proj.scale;
    const view = deps.getView();
    const { width: vpW, height: vpH } = deps.viewportSize();
    deps.setView(
      {
        zoom: view.zoom,
        x: vpW / 2 - worldX * view.zoom,
        y: vpH / 2 - worldY * view.zoom,
      },
      true,
    );
  }

  const onPointerDown = (event: PointerEvent) => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    draggingPointer = event.pointerId;
    dragSvgRect = svg.getBoundingClientRect();
    try {
      svg.setPointerCapture(event.pointerId);
    } catch {
      /* ignore */
    }
    panToClientPoint(event.clientX, event.clientY);
  };

  const onPointerMove = (event: PointerEvent) => {
    if (draggingPointer !== event.pointerId) return;
    event.preventDefault();
    event.stopPropagation();
    panToClientPoint(event.clientX, event.clientY);
  };

  const onPointerUp = (event: PointerEvent) => {
    if (draggingPointer !== event.pointerId) return;
    draggingPointer = null;
    dragSvgRect = null;
    try {
      svg.releasePointerCapture(event.pointerId);
    } catch {
      /* ignore */
    }
  };

  const stopWheel = (event: WheelEvent) => {
    event.stopPropagation();
  };

  svg.addEventListener("pointerdown", onPointerDown);
  svg.addEventListener("pointermove", onPointerMove);
  svg.addEventListener("pointerup", onPointerUp);
  svg.addEventListener("pointercancel", onPointerUp);
  element.addEventListener("wheel", stopWheel, { passive: true });

  return {
    element,
    isOpen: () => open,
    setOpen(next: boolean) {
      open = next;
      render();
    },
    toggle(force?: boolean) {
      open = force ?? !open;
      render();
      return open;
    },
    renderBoards,
    renderViewport,
    render,
    destroy() {
      svg.removeEventListener("pointerdown", onPointerDown);
      svg.removeEventListener("pointermove", onPointerMove);
      svg.removeEventListener("pointerup", onPointerUp);
      svg.removeEventListener("pointercancel", onPointerUp);
      element.removeEventListener("wheel", stopWheel);
      boardRects.clear();
      element.remove();
    },
  };
}
