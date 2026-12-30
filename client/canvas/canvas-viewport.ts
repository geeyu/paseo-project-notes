import type { DesignView } from "../../shared/canvas/rpc";
import type { RuntimeCommand } from "../../shared/canvas/runtime-protocol";
import type { Board, CanvasApi, Translate } from "./canvas-dom";
import {
  bounds,
  centerOn,
  fitView,
  layoutBoards,
  MAX_PAGE_HEIGHT,
  stepZoom,
  type View,
  zoomAt,
} from "./layout";
import { describeError } from "./types";

export interface CanvasViewportDeps {
  win: Window & typeof globalThis;
  root: HTMLElement;
  viewport: HTMLElement;
  world: HTMLElement;
  zoomLabel: HTMLElement;
  readableButton: HTMLButtonElement;
  overviewButton: HTMLButtonElement;
  boards: Map<string, Board>;
  api: CanvasApi;
  t: Translate;
  isDestroyed(): boolean;
  isReadOnly?(): boolean;
  getSlug(): string | null;
  getDesign(): DesignView | null;
  broadcast(message: RuntimeCommand): void;
  hasOpenPopover(): boolean;
  closePopover(): void;
  positionPopover(): void;
  onViewChange?(): void;
  onAfterLayout(): void;
  onBoardDragMove?(boardId: string): void;
  onViewportShow?(): void;
  recordArtboardMove(
    boardId: string,
    before: { x: number; y: number } | null,
    after: { x: number; y: number } | null,
  ): void;
  toast(message: string): void;
}

export interface CanvasViewportController {
  getView(): View;
  viewportSize(): { width: number; height: number };
  toScreen(boardId: string, rect: { x: number; y: number; width: number; height: number }): { x: number; y: number; width: number; height: number } | null;
  contentBounds(): ReturnType<typeof bounds>;
  applyView(): void;
  setView(next: View, byUser: boolean): void;
  animateView(target: View, durationMs?: number): void;
  cancelViewAnim(): void;
  fit(): void;
  readableView(selectedBoardId?: string): void;
  restoreOverview(): void;
  zoomStep(direction: 1 | -1): void;
  wheel(deltaX: number, deltaY: number, zoom: boolean, px: number, py: number): void;
  queueLayout(): void;
  resizeBoard(board: Board, height: number): void;
  focusBoard(boardId: string): void;
  boardCameraFor(boardId: string): View | null;
  centerRect(boardId: string, rect: { x: number; y: number; width: number; height: number }): void;
  setBoardPosition(board: Board, position: { x: number; y: number } | null): void;
  startBoardDrag(board: Board, event: PointerEvent): void;
  panFrom(board: Board, x: number, y: number): void;
  stopMiddlePanIfActive(): void;
  setSpaceHeld(held: boolean): void;
  isSpaceHeld(): boolean;
  isDragging(): boolean;
  syncPanningClasses(): void;
  resetForDesignSwitch(): void;
  destroy(): void;
}

export function createCanvasViewport(deps: CanvasViewportDeps): CanvasViewportController {
  const {
    win,
    root,
    viewport,
    world,
    zoomLabel,
    readableButton,
    overviewButton,
    boards,
    api,
    t,
  } = deps;

  let view: View = { x: 48, y: 48, zoom: 1 };
  let userMoved = false;
  let readableReturn: View | null = null;
  let pendingFocusBoardId: string | null = null;
  let spaceHeld = false;
  let sentZoom = 0;
  let zoomQueued = false;
  let viewAnimRaf = 0;
  let viewApplyRaf = 0;
  let layoutQueued = false;
  let lastLabelZoom = -1;
  let labelsDirty = true;
  let lastZoomPct = "";
  let cachedRect: { left: number; top: number; width: number; height: number } | null = null;
  let wasHidden = false;

  /**
   * A pan in progress, in client coordinates. `pointer` is null for a middle-button drag that
   * began over an artboard: its press went to the iframe, and the window follows the rest.
   */
  let drag: { x: number; y: number; view: View; pointer: number | null } | null = null;

  function refreshViewportRect(): { left: number; top: number; width: number; height: number } {
    const rect = viewport.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) {
      cachedRect = { left: rect.left, top: rect.top, width: rect.width, height: rect.height };
      return cachedRect;
    }
    if (cachedRect) return cachedRect;
    return { left: rect.left, top: rect.top, width: viewport.clientWidth, height: viewport.clientHeight };
  }

  function getCachedViewportRect(): { left: number; top: number; width: number; height: number } {
    return cachedRect ?? refreshViewportRect();
  }

  function viewportSize(): { width: number; height: number } {
    const rect = getCachedViewportRect();
    return { width: rect.width, height: rect.height };
  }

  function toScreen(boardId: string, rect: { x: number; y: number; width: number; height: number }) {
    const placed = boards.get(boardId)?.placed;
    if (!placed) return null;
    return {
      x: view.x + (placed.x + rect.x) * view.zoom,
      y: view.y + (placed.y + rect.y) * view.zoom,
      width: rect.width * view.zoom,
      height: rect.height * view.zoom,
    };
  }

  function contentBounds() {
    return bounds([...boards.values()].flatMap((board) => (board.placed ? [board.placed] : [])));
  }

  function sendZoom(): void {
    zoomQueued = false;
    if (sentZoom === view.zoom) return;
    sentZoom = view.zoom;
    deps.broadcast({ type: "zoom", zoom: view.zoom });
  }

  function applyView(): void {
    viewApplyRaf = 0;
    if (!zoomQueued && sentZoom !== view.zoom) {
      zoomQueued = true;
      win.requestAnimationFrame(sendZoom);
    }
    world.style.transform = `translate3d(${view.x}px, ${view.y}px, 0) scale(${view.zoom})`;
    const nextPct = `${Math.round(view.zoom * 100)}%`;
    if (nextPct !== lastZoomPct) {
      lastZoomPct = nextPct;
      zoomLabel.textContent = nextPct;
    }
    // Counter-scaled titles overlap into unreadable rows when zoomed far out (e.g. a 40-artboard design at 5%).
    // Skip re-applying label transforms during pure panning when zoom has not changed.
    if (labelsDirty || lastLabelZoom !== view.zoom) {
      const prevShow = lastLabelZoom >= 0.22;
      const showLabels = view.zoom >= 0.22;
      const force = labelsDirty;
      labelsDirty = false;
      lastLabelZoom = view.zoom;
      if (force || showLabels || prevShow) {
        const labelTransform = `scale(${showLabels ? 1 / view.zoom : 1})`;
        const labelOpacity = showLabels ? "1" : "0";
        for (const board of boards.values()) {
          board.label.style.transform = labelTransform;
          board.label.style.opacity = labelOpacity;
        }
      }
    }
    deps.positionPopover();
    deps.onViewChange?.();
  }

  function scheduleViewApply(): void {
    if (viewApplyRaf) return;
    viewApplyRaf = win.requestAnimationFrame(applyView);
  }

  function cancelViewAnim(): void {
    if (viewAnimRaf) {
      win.cancelAnimationFrame(viewAnimRaf);
      viewAnimRaf = 0;
    }
  }

  function setView(next: View, byUser: boolean, deferFrame = false): void {
    cancelViewAnim();
    view = next;
    if (byUser) {
      userMoved = true;
      pendingFocusBoardId = null;
      readableButton.classList.remove("dc-on");
      overviewButton.classList.remove("dc-on");
    }
    if (deferFrame) scheduleViewApply();
    else applyView();
  }

  function animateView(target: View, durationMs = 380): void {
    cancelViewAnim();
    const reduced = typeof win.matchMedia === "function" && win.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (reduced || durationMs <= 0) {
      setView(target, true);
      return;
    }
    const start: View = { ...view };
    const t0 = performance.now();
    const step = (now: number) => {
      const p = Math.min(1, (now - t0) / durationMs);
      const ease = 1 - Math.pow(1 - p, 3);
      view = {
        x: start.x + (target.x - start.x) * ease,
        y: start.y + (target.y - start.y) * ease,
        zoom: start.zoom + (target.zoom - start.zoom) * ease,
      };
      userMoved = true;
      pendingFocusBoardId = null;
      applyView();
      if (p < 1 && !deps.isDestroyed()) viewAnimRaf = win.requestAnimationFrame(step);
      else viewAnimRaf = 0;
    };
    viewAnimRaf = win.requestAnimationFrame(step);
  }

  function centeredBoard(selectedBoardId?: string): Board | null {
    const selected = selectedBoardId ? boards.get(selectedBoardId) : undefined;
    if (selected?.placed) return selected;
    const { width, height } = viewportSize();
    const cx = (width / 2 - view.x) / view.zoom;
    const cy = (height / 2 - view.y) / view.zoom;
    let best: Board | null = null;
    let bestDistance = Infinity;
    for (const board of boards.values()) {
      const placed = board.placed;
      if (!placed) continue;
      const distance = Math.hypot(placed.x + placed.width / 2 - cx, placed.y + placed.height / 2 - cy);
      if (distance < bestDistance) {
        bestDistance = distance;
        best = board;
      }
    }
    return best;
  }

  function fit(): void {
    const { width, height } = viewportSize();
    setView(fitView(contentBounds(), width, height), false);
    userMoved = false;
    readableReturn = null;
    readableButton.classList.remove("dc-on");
    overviewButton.classList.remove("dc-on");
  }

  function readableView(selectedBoardId?: string): void {
    const board = centeredBoard(selectedBoardId);
    if (!board?.placed) {
      fit();
      return;
    }
    const { width } = viewportSize();
    const placed = board.placed;
    if (!readableReturn) readableReturn = view;
    const zoom = Math.max(0.35, Math.min(1.25, (width - 48) / placed.width));
    setView({ x: (width - placed.width * zoom) / 2 - placed.x * zoom, y: 24 - placed.y * zoom, zoom }, true);
    readableButton.classList.add("dc-on");
    overviewButton.classList.remove("dc-on");
  }

  function restoreOverview(): void {
    if (readableReturn) {
      setView(readableReturn, false);
      readableReturn = null;
    } else {
      fit();
    }
    readableButton.classList.remove("dc-on");
    overviewButton.classList.add("dc-on");
  }

  function zoomStep(direction: 1 | -1): void {
    const { width, height } = viewportSize();
    setView(zoomAt(view, stepZoom(view.zoom, direction), width / 2, height / 2), true);
  }

  function wheel(deltaX: number, deltaY: number, zoom: boolean, px: number, py: number): void {
    if (zoom) {
      const step = Math.max(-60, Math.min(60, deltaY));
      setView(zoomAt(view, view.zoom * Math.exp(-step * 0.01), px, py), true, true);
    } else {
      setView({ ...view, x: view.x - deltaX, y: view.y - deltaY }, true, true);
    }
  }

  function focusBoard(boardId: string): void {
    const board = boards.get(boardId);
    if (!board?.placed) {
      pendingFocusBoardId = boardId;
      return;
    }
    pendingFocusBoardId = null;
    for (const other of boards.values()) other.wrap.classList.toggle("dc-focus", other === board);
    const { width, height } = viewportSize();
    const top = { ...board.placed, height: Math.min(board.placed.height, height / view.zoom) };
    setView(centerOn(view, top, width, height), true);
    setTimeout(() => board.wrap.classList.remove("dc-focus"), 1600);
  }

  function boardCameraFor(boardId: string): View | null {
    const board = boards.get(boardId);
    if (!board?.placed) return null;
    const { width, height } = viewportSize();
    const padX = 88;
    const padY = 96;
    const fitW = (width - padX * 2) / Math.max(board.placed.width, 1);
    const fitH = (height - padY * 2) / Math.max(Math.min(board.placed.height, 960), 1);
    const zoom = Math.max(0.28, Math.min(1.08, Math.min(fitW, fitH)));
    return {
      zoom,
      x: (width - board.placed.width * zoom) / 2 - board.placed.x * zoom,
      y: Math.max(40, (height - Math.min(board.placed.height, 960) * zoom) / 2) - board.placed.y * zoom,
    };
  }

  function centerRect(boardId: string, rect: { x: number; y: number; width: number; height: number }): void {
    const board = boards.get(boardId);
    if (!board?.placed) return;
    const { width, height } = viewportSize();
    setView(
      centerOn(
        view,
        { x: board.placed.x + rect.x, y: board.placed.y + rect.y, width: rect.width, height: rect.height },
        width,
        height,
      ),
      true,
    );
  }

  function relayout(): void {
    layoutQueued = false;
    const design = deps.getDesign();
    if (!design?.manifest) return;
    const order = design.artboards.map((artboard) => boards.get(artboard.id)).filter((b): b is Board => !!b);
    const placed = layoutBoards(
      order.map((board) => ({
        id: board.view.id,
        width: board.view.width,
        height: board.height,
        ...(board.view.group !== undefined ? { group: board.view.group } : {}),
        ...(board.view.x !== undefined && board.view.y !== undefined ? { x: board.view.x, y: board.view.y } : {}),
      })),
    );
    for (const rect of placed) {
      const board = boards.get(rect.id);
      if (!board) continue;
      board.placed = rect;
      Object.assign(board.wrap.style, {
        left: `${rect.x}px`,
        top: `${rect.y}px`,
        width: `${rect.width}px`,
        height: `${rect.height}px`,
      });
      if (board.frame) board.frame.style.height = `${rect.height}px`;
      if (board.picture) board.picture.style.height = `${rect.height}px`;
    }
    labelsDirty = true;
    if (pendingFocusBoardId && boards.get(pendingFocusBoardId)?.placed) {
      const targetId = pendingFocusBoardId;
      pendingFocusBoardId = null;
      focusBoard(targetId);
    } else if (!userMoved) {
      fit();
    } else {
      applyView();
    }
    deps.onAfterLayout();
  }

  function queueLayout(): void {
    if (layoutQueued) return;
    layoutQueued = true;
    win.requestAnimationFrame(relayout);
  }

  function resizeBoard(board: Board, height: number): void {
    if (board.view.height) return;
    const next = Math.min(MAX_PAGE_HEIGHT, Math.max(120, Math.ceil(height)));
    if (Math.abs(next - board.height) < 1) return;
    board.height = next;
    queueLayout();
  }

  function setBoardPosition(board: Board, position: { x: number; y: number } | null): void {
    const { x: _x, y: _y, ...rest } = board.view;
    board.view = position ? { ...rest, x: position.x, y: position.y } : rest;
    queueLayout();
  }

  /** An artboard's title drags the artboard; a click without dragging centres it. */
  function startBoardDrag(board: Board, event: PointerEvent): void {
    if (event.button !== 0) return;
    event.stopPropagation();
    if (!board.placed || spaceHeld) return;
    if (deps.isReadOnly?.()) {
      focusBoard(board.view.id);
      return;
    }
    event.preventDefault();
    const start = { x: board.placed.x, y: board.placed.y };
    const before =
      board.view.x !== undefined && board.view.y !== undefined ? { x: board.view.x, y: board.view.y } : null;
    const from = { x: event.clientX, y: event.clientY };
    let moved = false;
    let dragDx = 0;
    let dragDy = 0;
    let dragRaf = 0;
    board.label.setPointerCapture(event.pointerId);
    world.classList.add("dc-panning");

    const flushBoardDrag = () => {
      dragRaf = 0;
      if (!board.placed) return;
      const rx = Math.round(dragDx);
      const ry = Math.round(dragDy);
      board.placed = { ...board.placed, x: start.x + rx, y: start.y + ry };
      // Composite-only GPU transform during drag (zero left/top layout reflow).
      board.wrap.style.transform = `translate3d(${rx}px, ${ry}px, 0)`;
      deps.positionPopover();
      if (deps.onBoardDragMove) deps.onBoardDragMove(board.view.id);
      else deps.onAfterLayout();
    };

    const move = (next: PointerEvent) => {
      const dx = (next.clientX - from.x) / view.zoom;
      const dy = (next.clientY - from.y) / view.zoom;
      if (!moved && Math.abs(dx) + Math.abs(dy) < 3 / view.zoom) return;
      moved = true;
      dragDx = dx;
      dragDy = dy;
      if (!dragRaf) dragRaf = win.requestAnimationFrame(flushBoardDrag);
    };
    const up = () => {
      board.label.removeEventListener("pointermove", move);
      board.label.removeEventListener("pointerup", up);
      board.label.removeEventListener("pointercancel", up);
      if (dragRaf) {
        win.cancelAnimationFrame(dragRaf);
        dragRaf = 0;
      }
      if (!spaceHeld) world.classList.remove("dc-panning");
      if (!moved) {
        focusBoard(board.view.id);
        return;
      }
      const slug = deps.getSlug();
      if (!board.placed) return;
      const finalX = start.x + Math.round(dragDx);
      const finalY = start.y + Math.round(dragDy);
      board.placed = { ...board.placed, x: finalX, y: finalY };
      board.wrap.style.transform = "";
      board.wrap.style.left = `${finalX}px`;
      board.wrap.style.top = `${finalY}px`;
      if (!slug) {
        deps.onAfterLayout();
        return;
      }
      const after = { x: finalX, y: finalY };
      userMoved = true;
      setBoardPosition(board, after);
      api.moveArtboard(slug, board.view.id, after).then(
        () => {
          deps.recordArtboardMove(board.view.id, before, after);
        },
        (error) => {
          setBoardPosition(board, before);
          deps.toast(t("moveFailed", { error: describeError(error) }));
        },
      );
    };
    board.label.addEventListener("pointermove", move);
    board.label.addEventListener("pointerup", up);
    board.label.addEventListener("pointercancel", up);
  }

  function startDrag(x: number, y: number, pointer: number | null): void {
    drag = { x, y, view, pointer };
    viewport.classList.add("dc-grabbing");
    world.classList.add("dc-panning");
    root.focus({ preventScroll: true });
  }

  function dragTo(x: number, y: number): void {
    if (drag) setView({ ...drag.view, x: drag.view.x + x - drag.x, y: drag.view.y + y - drag.y }, true, true);
  }

  function stopDrag(): void {
    drag = null;
    viewport.classList.remove("dc-grabbing");
    if (!spaceHeld) world.classList.remove("dc-panning");
  }

  /** A middle-button press over an artboard, at a point in its page. */
  function panFrom(board: Board, x: number, y: number): void {
    if (drag) return;
    const screen = toScreen(board.view.id, { x, y, width: 0, height: 0 });
    if (!screen) return;
    const rect = getCachedViewportRect();
    startDrag(rect.left + screen.x, rect.top + screen.y, null);
  }

  function syncPanningClasses(): void {
    viewport.classList.toggle("dc-grab", spaceHeld);
    if (!drag) world.classList.toggle("dc-panning", spaceHeld);
  }

  function setSpaceHeld(held: boolean): void {
    spaceHeld = held;
    syncPanningClasses();
  }

  const onWheel = (event: WheelEvent) => {
    event.preventDefault();
    const rect = getCachedViewportRect();
    wheel(
      event.deltaX,
      event.deltaY,
      event.ctrlKey || event.metaKey,
      event.clientX - rect.left,
      event.clientY - rect.top,
    );
  };

  const onPointerDown = (event: PointerEvent) => {
    const onBackground = event.target === viewport || event.target === world;
    if (!(onBackground || spaceHeld || event.button === 1)) return;
    if (event.button !== 0 && event.button !== 1) return;
    if (deps.hasOpenPopover() && onBackground && !spaceHeld) deps.closePopover();
    refreshViewportRect();
    startDrag(event.clientX, event.clientY, event.pointerId);
    viewport.setPointerCapture(event.pointerId);
    event.preventDefault();
  };

  const onPointerMove = (event: PointerEvent) => {
    if (!drag || event.pointerId !== drag.pointer) return;
    dragTo(event.clientX, event.clientY);
  };

  const endDrag = (event: PointerEvent) => {
    if (!drag || event.pointerId !== drag.pointer) return;
    stopDrag();
  };

  // The artboards let the pointer through once the pan starts, so the window hears the rest.
  const followPan = (event: PointerEvent) => {
    if (drag?.pointer !== null || event.pointerType !== "mouse") return;
    if (event.buttons & 4) dragTo(event.clientX, event.clientY);
    else stopDrag();
  };

  const endPan = (event: PointerEvent) => {
    if (drag?.pointer !== null || event.button !== 1) return;
    dragTo(event.clientX, event.clientY);
    stopDrag();
  };

  const onWinResize = () => {
    refreshViewportRect();
  };

  viewport.addEventListener("wheel", onWheel, { passive: false });
  viewport.addEventListener("pointerdown", onPointerDown);
  viewport.addEventListener("pointermove", onPointerMove);
  viewport.addEventListener("pointerup", endDrag);
  viewport.addEventListener("pointercancel", endDrag);
  win.addEventListener("pointermove", followPan);
  win.addEventListener("pointerup", endPan);
  win.addEventListener("resize", onWinResize, { passive: true });

  const resizeObserver = new win.ResizeObserver(() => {
    const rect = viewport.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) {
      wasHidden = true;
      return;
    }
    const prevW = cachedRect?.width ?? 0;
    const prevH = cachedRect?.height ?? 0;
    cachedRect = { left: rect.left, top: rect.top, width: rect.width, height: rect.height };
    if (wasHidden) {
      wasHidden = false;
      deps.onViewportShow?.();
    }
    if (!userMoved) fit();
    else if (prevW !== rect.width || prevH !== rect.height) {
      deps.positionPopover();
      deps.onViewChange?.();
    }
  });
  resizeObserver.observe(viewport);
  refreshViewportRect();

  return {
    getView: () => view,
    viewportSize,
    toScreen,
    contentBounds,
    applyView,
    setView: (next, byUser) => setView(next, byUser, false),
    animateView,
    cancelViewAnim,
    fit,
    readableView,
    restoreOverview,
    zoomStep,
    wheel,
    queueLayout,
    resizeBoard,
    focusBoard,
    boardCameraFor,
    centerRect,
    setBoardPosition,
    startBoardDrag,
    panFrom,
    stopMiddlePanIfActive() {
      if (drag?.pointer === null) stopDrag();
    },
    setSpaceHeld,
    isSpaceHeld: () => spaceHeld,
    isDragging: () => drag !== null,
    syncPanningClasses,
    resetForDesignSwitch() {
      pendingFocusBoardId = null;
      userMoved = false;
      readableReturn = null;
      labelsDirty = true;
    },
    destroy() {
      cancelViewAnim();
      if (viewApplyRaf) {
        win.cancelAnimationFrame(viewApplyRaf);
        viewApplyRaf = 0;
      }
      resizeObserver.disconnect();
      viewport.removeEventListener("wheel", onWheel);
      viewport.removeEventListener("pointerdown", onPointerDown);
      viewport.removeEventListener("pointermove", onPointerMove);
      viewport.removeEventListener("pointerup", endDrag);
      viewport.removeEventListener("pointercancel", endDrag);
      win.removeEventListener("pointermove", followPan);
      win.removeEventListener("pointerup", endPan);
      win.removeEventListener("resize", onWinResize);
    },
  };
}
