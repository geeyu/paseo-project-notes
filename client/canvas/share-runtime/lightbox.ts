export const LIGHTBOX_MIN_SCALE = 0.5;
export const LIGHTBOX_MAX_SCALE = 4.0;

export interface LightboxViewTransform {
  x: number;
  y: number;
  scale: number;
}

export interface LightboxBoardItem {
  id: string;
  title: string;
  displayTitle: string;
  src: string;
  isImage: boolean;
  width: number;
  height?: number;
}

export interface ShareLightboxOptions {
  boards: readonly LightboxBoardItem[];
  label: (key: string, fallback?: string) => string;
  getMeasuredHeight: (boardId: string) => number;
  requestFrameSize: (frame: HTMLIFrameElement | null) => void;
  bindFrameKeys: (frame: HTMLIFrameElement | null) => void;
  onActiveBoardChange?: (boardId: string) => void;
}

export interface ShareLightboxController {
  open(boardId?: string | null): void;
  close(): void;
  isOpen(): boolean;
  step(delta: number): void;
  zoomBy(factor: number): void;
  reset(): void;
  setFit(): void;
  setActual(): void;
  handleKey(ev: KeyboardEvent): boolean;
  syncLang(): void;
  onMeasuredHeight(boardId: string, height: number): void;
  getFrame(): HTMLIFrameElement | null;
  getCurrentBoardId(): string | null;
}

export function clampLightboxScale(scale: number, min = LIGHTBOX_MIN_SCALE, max = LIGHTBOX_MAX_SCALE): number {
  if (!Number.isFinite(scale)) return 1;
  return Math.max(min, Math.min(max, scale));
}

export function zoomAroundPoint(
  view: LightboxViewTransform,
  factor: number,
  anchorX: number,
  anchorY: number,
  min = LIGHTBOX_MIN_SCALE,
  max = LIGHTBOX_MAX_SCALE,
): LightboxViewTransform {
  const nextScale = clampLightboxScale(view.scale * factor, min, max);
  const wx = (anchorX - view.x) / view.scale;
  const wy = (anchorY - view.y) / view.scale;
  return {
    scale: nextScale,
    x: anchorX - wx * nextScale,
    y: anchorY - wy * nextScale,
  };
}

export function computePinchStep(
  view: LightboxViewTransform,
  prevMidX: number,
  prevMidY: number,
  prevDist: number,
  nextMidX: number,
  nextMidY: number,
  nextDist: number,
  min = LIGHTBOX_MIN_SCALE,
  max = LIGHTBOX_MAX_SCALE,
): LightboxViewTransform {
  const factor = prevDist > 4 && nextDist > 4 ? nextDist / prevDist : 1;
  const nextScale = clampLightboxScale(view.scale * factor, min, max);
  const wx = (prevMidX - view.x) / view.scale;
  const wy = (prevMidY - view.y) / view.scale;
  return {
    scale: nextScale,
    x: nextMidX - wx * nextScale,
    y: nextMidY - wy * nextScale,
  };
}

export function createShareLightbox(options: ShareLightboxOptions): ShareLightboxController {
  const { boards, label, getMeasuredHeight, requestFrameSize, bindFrameKeys, onActiveBoardChange } = options;

  let mounted = false;
  let openState = false;
  let currentId: string | null = boards[0]?.id ?? null;
  let interactiveMode = false;
  let previousFocus: HTMLElement | null = null;

  let view: LightboxViewTransform = { x: 0, y: 0, scale: 1 };
  let baseView: LightboxViewTransform = { x: 0, y: 0, scale: 1 };
  let transformRaf = 0;
  let stageRect: { left: number; top: number; width: number; height: number } | null = null;
  let stageResizeObserver: ResizeObserver | null = null;

  let backdrop: HTMLDivElement | null = null;
  let stage: HTMLDivElement | null = null;
  let world: HTMLDivElement | null = null;
  let surface: HTMLDivElement | null = null;
  let frameEl: HTMLIFrameElement | null = null;
  let imgEl: HTMLImageElement | null = null;
  let shieldEl: HTMLDivElement | null = null;
  let seqEl: HTMLSpanElement | null = null;
  let titleEl: HTMLSpanElement | null = null;
  let pctBtn: HTMLButtonElement | null = null;
  let zoomOutBtn: HTMLButtonElement | null = null;
  let zoomInBtn: HTMLButtonElement | null = null;
  let fitBtn: HTMLButtonElement | null = null;
  let actualBtn: HTMLButtonElement | null = null;
  let interactBtn: HTMLButtonElement | null = null;
  let prevBtn: HTMLButtonElement | null = null;
  let nextBtn: HTMLButtonElement | null = null;
  let openLink: HTMLAnchorElement | null = null;
  let closeBtn: HTMLButtonElement | null = null;

  const pointers = new Map<number, { x: number; y: number }>();
  let pinchState: { midX: number; midY: number; dist: number } | null = null;
  let singleDrag: { pointerId: number; startX: number; startY: number; viewX: number; viewY: number; moved: boolean } | null = null;
  let lastTap = { time: 0, x: 0, y: 0 };

  function boardIndex(id: string | null): number {
    if (!id) return -1;
    for (let i = 0; i < boards.length; i += 1) {
      if (boards[i]!.id === id) return i;
    }
    return -1;
  }

  function currentBoard(): LightboxBoardItem | null {
    const idx = boardIndex(currentId);
    return idx >= 0 ? boards[idx]! : null;
  }

  function boardDimensions(board: LightboxBoardItem): { width: number; height: number } {
    const width = board.width > 0 ? board.width : 1440;
    const isPhone = width <= 520;
    if (board.isImage && imgEl && imgEl.naturalWidth > 0 && imgEl.naturalHeight > 0) {
      return { width: imgEl.naturalWidth, height: imgEl.naturalHeight };
    }
    const baseHeight = board.height || (isPhone ? 844 : 900);
    const measured = getMeasuredHeight(board.id) || 0;
    return { width, height: Math.min(24000, Math.max(baseHeight, measured)) };
  }

  function refreshStageRect(): { left: number; top: number; width: number; height: number } {
    if (stage) {
      const rect = stage.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        stageRect = { left: rect.left, top: rect.top, width: rect.width, height: rect.height };
      }
    }
    return stageRect ?? { left: 0, top: 0, width: window.innerWidth, height: Math.max(240, window.innerHeight - 56) };
  }

  function getCachedStageRect(): { left: number; top: number; width: number; height: number } {
    return stageRect ?? refreshStageRect();
  }

  function applyTransform(): void {
    transformRaf = 0;
    if (!world) return;
    world.style.transform = `translate3d(${view.x}px, ${view.y}px, 0) scale(${view.scale})`;
    if (pctBtn) pctBtn.textContent = `${Math.round(view.scale * 100)}%`;
    actualBtn?.classList.toggle("active", Math.abs(view.scale - 1) < 0.02);
  }

  function scheduleTransform(): void {
    if (transformRaf) return;
    if (typeof requestAnimationFrame === "function") {
      transformRaf = requestAnimationFrame(applyTransform);
    } else {
      applyTransform();
    }
  }

  function computeFitTransform(board: LightboxBoardItem, targetScale?: number): LightboxViewTransform {
    const rect = refreshStageRect();
    const vw = Math.max(320, rect.width || window.innerWidth);
    const vh = Math.max(240, rect.height || window.innerHeight - 56);
    const dim = boardDimensions(board);
    const padX = vw < 640 ? 16 : 48;
    const padY = vw < 640 ? 16 : 36;
    const fitW = (vw - padX * 2) / dim.width;
    const fitH = (vh - padY * 2) / Math.min(dim.height, 1400);
    const autoScale = clampLightboxScale(Math.min(1, fitW, dim.width <= 520 ? fitH : fitW));
    const scale = targetScale !== undefined ? clampLightboxScale(targetScale) : autoScale;
    const scaledW = dim.width * scale;
    const scaledH = dim.height * scale;
    const x = scaledW < vw ? Math.round((vw - scaledW) / 2) : Math.round(padX / 2);
    const y = scaledH < vh ? Math.round((vh - scaledH) / 2) : Math.round(padY / 2);
    return { x, y, scale };
  }

  function syncSurfaceSize(board: LightboxBoardItem): void {
    if (!surface) return;
    const dim = boardDimensions(board);
    surface.style.width = `${dim.width}px`;
    surface.style.height = `${dim.height}px`;
    if (frameEl && !board.isImage) {
      frameEl.style.width = `${dim.width}px`;
      frameEl.style.height = `${dim.height}px`;
    }
    if (imgEl && board.isImage) {
      imgEl.style.width = `${dim.width}px`;
      imgEl.style.height = `${dim.height}px`;
    }
  }

  function syncLang(): void {
    if (!mounted) return;
    if (zoomOutBtn) {
      const t = label("lightboxZoomOut", "Zoom out (-)");
      zoomOutBtn.title = t;
      zoomOutBtn.setAttribute("aria-label", t);
    }
    if (zoomInBtn) {
      const t = label("lightboxZoomIn", "Zoom in (+)");
      zoomInBtn.title = t;
      zoomInBtn.setAttribute("aria-label", t);
    }
    if (pctBtn) {
      const t = label("lightboxReset", "Reset zoom (0)");
      pctBtn.title = t;
      pctBtn.setAttribute("aria-label", t);
    }
    if (fitBtn) fitBtn.textContent = label("zoomFit", "Fit");
    if (actualBtn) actualBtn.textContent = label("zoomActual", "1:1");
    if (interactBtn) {
      interactBtn.textContent = interactiveMode
        ? label("lightboxPanMode", "Pan")
        : label("lightboxInteractMode", "Interact");
      interactBtn.classList.toggle("active", interactiveMode);
    }
    if (prevBtn) {
      const t = label("prevPage", "Prev");
      prevBtn.title = t;
      prevBtn.setAttribute("aria-label", t);
    }
    if (nextBtn) {
      const t = label("nextPage", "Next");
      nextBtn.title = t;
      nextBtn.setAttribute("aria-label", t);
    }
    if (openLink) {
      const t = label("openNewWindow", "Open page in new tab");
      openLink.title = t;
      openLink.setAttribute("aria-label", t);
    }
    if (closeBtn) {
      const t = label("lightboxClose", "Close (Esc)");
      closeBtn.title = t;
      closeBtn.setAttribute("aria-label", t);
    }
  }

  function syncInteractMode(): void {
    if (shieldEl) shieldEl.hidden = interactiveMode;
    backdrop?.classList.toggle("is-interactive", interactiveMode);
    syncLang();
  }

  function renderBoard(boardId: string, resetView: boolean): void {
    const idx = boardIndex(boardId);
    if (idx < 0) return;
    const board = boards[idx]!;
    currentId = board.id;
    onActiveBoardChange?.(board.id);

    if (seqEl) {
      seqEl.textContent = `${String(idx + 1).padStart(2, "0")}/${String(boards.length).padStart(2, "0")}`;
    }
    if (titleEl) titleEl.textContent = board.displayTitle || board.title;
    if (prevBtn) prevBtn.disabled = idx <= 0;
    if (nextBtn) nextBtn.disabled = idx >= boards.length - 1;
    if (openLink) openLink.href = board.src;

    if (board.isImage && imgEl) {
      if (frameEl) frameEl.hidden = true;
      imgEl.hidden = false;
      imgEl.setAttribute("data-board-id", board.id);
      imgEl.alt = board.title;
      if (imgEl.getAttribute("src") !== board.src) imgEl.src = board.src;
    } else if (frameEl) {
      if (imgEl) imgEl.hidden = true;
      frameEl.hidden = false;
      if (frameEl.getAttribute("data-board-id") !== board.id) {
        frameEl.setAttribute("data-board-id", board.id);
        frameEl.title = board.title;
        frameEl.src = board.src;
      } else {
        requestFrameSize(frameEl);
      }
    }

    syncSurfaceSize(board);
    if (resetView) {
      baseView = computeFitTransform(board);
      view = { ...baseView };
      applyTransform();
    }
  }

  function mountOnce(): void {
    if (mounted) return;
    mounted = true;

    backdrop = document.createElement("div");
    backdrop.className = "lightbox-backdrop";
    backdrop.id = "share-lightbox";
    backdrop.setAttribute("role", "dialog");
    backdrop.setAttribute("aria-modal", "true");
    backdrop.hidden = true;

    const bar = document.createElement("div");
    bar.className = "lightbox-bar";

    const barLeft = document.createElement("div");
    barLeft.className = "lightbox-bar-left";
    seqEl = document.createElement("span");
    seqEl.className = "deck-num mono";
    titleEl = document.createElement("span");
    titleEl.className = "lightbox-title";
    barLeft.append(seqEl, titleEl);

    const barCenter = document.createElement("div");
    barCenter.className = "lightbox-bar-group";
    zoomOutBtn = document.createElement("button");
    zoomOutBtn.type = "button";
    zoomOutBtn.className = "demo-btn";
    zoomOutBtn.textContent = "−";
    zoomOutBtn.addEventListener("click", () => zoomBy(0.8));

    pctBtn = document.createElement("button");
    pctBtn.type = "button";
    pctBtn.className = "demo-btn mono";
    pctBtn.textContent = "100%";
    pctBtn.addEventListener("click", reset);

    zoomInBtn = document.createElement("button");
    zoomInBtn.type = "button";
    zoomInBtn.className = "demo-btn";
    zoomInBtn.textContent = "+";
    zoomInBtn.addEventListener("click", () => zoomBy(1.25));

    fitBtn = document.createElement("button");
    fitBtn.type = "button";
    fitBtn.className = "demo-btn";
    fitBtn.addEventListener("click", setFit);

    actualBtn = document.createElement("button");
    actualBtn.type = "button";
    actualBtn.className = "demo-btn mono";
    actualBtn.addEventListener("click", setActual);

    interactBtn = document.createElement("button");
    interactBtn.type = "button";
    interactBtn.className = "demo-btn";
    interactBtn.addEventListener("click", () => {
      interactiveMode = !interactiveMode;
      syncInteractMode();
    });

    barCenter.append(zoomOutBtn, pctBtn, zoomInBtn, fitBtn, actualBtn, interactBtn);

    const barRight = document.createElement("div");
    barRight.className = "lightbox-bar-group";
    prevBtn = document.createElement("button");
    prevBtn.type = "button";
    prevBtn.className = "demo-btn";
    prevBtn.textContent = "‹";
    prevBtn.addEventListener("click", () => step(-1));

    nextBtn = document.createElement("button");
    nextBtn.type = "button";
    nextBtn.className = "demo-btn";
    nextBtn.textContent = "›";
    nextBtn.addEventListener("click", () => step(1));

    openLink = document.createElement("a");
    openLink.className = "demo-btn";
    openLink.target = "_blank";
    openLink.rel = "noopener";
    openLink.textContent = "↗";

    closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "demo-btn lightbox-close-btn";
    closeBtn.textContent = "×";
    closeBtn.addEventListener("click", close);

    barRight.append(prevBtn, nextBtn, openLink, closeBtn);
    bar.append(barLeft, barCenter, barRight);

    stage = document.createElement("div");
    stage.className = "lightbox-stage";

    world = document.createElement("div");
    world.className = "lightbox-world";

    surface = document.createElement("div");
    surface.className = "lightbox-surface";

    frameEl = document.createElement("iframe");
    frameEl.className = "lightbox-frame";
    frameEl.setAttribute("sandbox", "allow-scripts");
    frameEl.addEventListener("load", () => {
      bindFrameKeys(frameEl);
      requestFrameSize(frameEl);
    });

    imgEl = document.createElement("img");
    imgEl.className = "lightbox-image";
    imgEl.hidden = true;
    imgEl.addEventListener("load", () => {
      const board = currentBoard();
      if (board && board.isImage) {
        syncSurfaceSize(board);
        baseView = computeFitTransform(board);
        view = { ...baseView };
        applyTransform();
      }
    });

    surface.append(frameEl, imgEl);
    world.appendChild(surface);

    shieldEl = document.createElement("div");
    shieldEl.className = "lightbox-pan-shield";

    stage.append(world, shieldEl);
    backdrop.append(bar, stage);
    document.body.appendChild(backdrop);

    if (typeof ResizeObserver === "function") {
      stageResizeObserver = new ResizeObserver(() => {
        if (openState) refreshStageRect();
      });
      stageResizeObserver.observe(stage);
    }

    // Wheel zoom around cursor position (rAF-batched + cached stage rect, zero sync reflow)
    stage.addEventListener(
      "wheel",
      (ev) => {
        if (!openState) return;
        ev.preventDefault();
        const rect = getCachedStageRect();
        const ax = ev.clientX - rect.left;
        const ay = ev.clientY - rect.top;
        if (ev.ctrlKey || ev.metaKey || Math.abs(ev.deltaX) < Math.abs(ev.deltaY)) {
          const factor = Math.exp(-Math.max(-80, Math.min(80, ev.deltaY)) * 0.0045);
          view = zoomAroundPoint(view, factor, ax, ay);
        } else {
          view = { ...view, x: view.x - ev.deltaX, y: view.y - ev.deltaY };
        }
        scheduleTransform();
      },
      { passive: false },
    );

    const getTwoPointers = () => {
      const vals = Array.from(pointers.values());
      const a = vals[0]!;
      const b = vals[1]!;
      return {
        midX: (a.x + b.x) / 2,
        midY: (a.y + b.y) / 2,
        dist: Math.hypot(b.x - a.x, b.y - a.y),
      };
    };

    stage.addEventListener("pointerdown", (ev) => {
      if (!openState) return;
      if (interactiveMode && ev.target !== stage) return;
      if (ev.pointerType === "mouse" && ev.button !== 0 && ev.button !== 1) return;
      const rect = refreshStageRect();
      const px = ev.clientX - rect.left;
      const py = ev.clientY - rect.top;
      pointers.set(ev.pointerId, { x: px, y: py });
      try {
        stage!.setPointerCapture?.(ev.pointerId);
      } catch {
        // Ignore capture error.
      }
      if (pointers.size === 2) {
        singleDrag = null;
        pinchState = getTwoPointers();
        stage!.classList.add("is-dragging");
      } else if (pointers.size === 1) {
        pinchState = null;
        singleDrag = {
          pointerId: ev.pointerId,
          startX: px,
          startY: py,
          viewX: view.x,
          viewY: view.y,
          moved: false,
        };
        stage!.classList.add("is-dragging");
      }
    });

    stage.addEventListener("pointermove", (ev) => {
      if (!openState || !pointers.has(ev.pointerId)) return;
      const rect = getCachedStageRect();
      const px = ev.clientX - rect.left;
      const py = ev.clientY - rect.top;
      pointers.set(ev.pointerId, { x: px, y: py });

      if (pointers.size >= 2 && pinchState) {
        const next = getTwoPointers();
        view = computePinchStep(
          view,
          pinchState.midX,
          pinchState.midY,
          pinchState.dist,
          next.midX,
          next.midY,
          next.dist,
        );
        pinchState = next;
        scheduleTransform();
      } else if (singleDrag && singleDrag.pointerId === ev.pointerId) {
        const dx = px - singleDrag.startX;
        const dy = py - singleDrag.startY;
        if (Math.hypot(dx, dy) > 4) singleDrag.moved = true;
        view = { ...view, x: singleDrag.viewX + dx, y: singleDrag.viewY + dy };
        scheduleTransform();
      }
    });

    const endPointer = (ev: PointerEvent) => {
      if (!pointers.has(ev.pointerId)) return;
      const wasSingleTap =
        singleDrag && singleDrag.pointerId === ev.pointerId && !singleDrag.moved && pointers.size === 1;
      const tapPos = pointers.get(ev.pointerId);
      pointers.delete(ev.pointerId);

      if (pointers.size >= 2) {
        pinchState = getTwoPointers();
        singleDrag = null;
      } else if (pointers.size === 1) {
        const [remainId, remainPos] = Array.from(pointers.entries())[0]!;
        pinchState = null;
        singleDrag = {
          pointerId: remainId,
          startX: remainPos.x,
          startY: remainPos.y,
          viewX: view.x,
          viewY: view.y,
          moved: true,
        };
      } else if (pointers.size === 0) {
        pinchState = null;
        singleDrag = null;
        stage?.classList.remove("is-dragging");
      }

      if (wasSingleTap && tapPos && ev.type === "pointerup") {
        const now = Date.now();
        if (now - lastTap.time < 320 && Math.hypot(tapPos.x - lastTap.x, tapPos.y - lastTap.y) < 28) {
          lastTap = { time: 0, x: 0, y: 0 };
          const targetZoom = view.scale < 1.6 ? 2.0 : baseView.scale;
          if (Math.abs(targetZoom - baseView.scale) < 0.05) {
            reset();
          } else {
            view = zoomAroundPoint(view, targetZoom / view.scale, tapPos.x, tapPos.y);
            applyTransform();
          }
        } else {
          lastTap = { time: now, x: tapPos.x, y: tapPos.y };
        }
      }
    };

    stage.addEventListener("pointerup", endPointer);
    stage.addEventListener("pointercancel", endPointer);
    stage.addEventListener("lostpointercapture", endPointer);

    syncInteractMode();
  }

  function open(boardId?: string | null): void {
    if (!boards.length) return;
    mountOnce();
    const targetId = boardId && boardIndex(boardId) >= 0 ? boardId : currentId ?? boards[0]!.id;
    if (!openState) {
      previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    }
    openState = true;
    interactiveMode = false;
    pointers.clear();
    pinchState = null;
    singleDrag = null;
    if (backdrop) backdrop.hidden = false;
    document.body.classList.add("lightbox-open");
    refreshStageRect();
    syncInteractMode();
    renderBoard(targetId, true);
    closeBtn?.focus?.();
  }

  function close(): void {
    if (!openState) return;
    openState = false;
    if (transformRaf && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(transformRaf);
      transformRaf = 0;
    }
    pointers.clear();
    pinchState = null;
    singleDrag = null;
    if (backdrop) backdrop.hidden = true;
    document.body.classList.remove("lightbox-open");
    previousFocus?.focus?.();
    previousFocus = null;
  }

  function step(delta: number): void {
    const idx = boardIndex(currentId);
    if (idx < 0) return;
    const next = idx + delta;
    if (next >= 0 && next < boards.length) {
      renderBoard(boards[next]!.id, true);
    }
  }

  function zoomBy(factor: number): void {
    if (!stage) return;
    const rect = getCachedStageRect();
    const cx = (rect.width || window.innerWidth) / 2;
    const cy = (rect.height || window.innerHeight - 56) / 2;
    view = zoomAroundPoint(view, factor, cx, cy);
    applyTransform();
  }

  function reset(): void {
    const board = currentBoard();
    if (!board) return;
    baseView = computeFitTransform(board);
    view = { ...baseView };
    applyTransform();
  }

  function setFit(): void {
    reset();
  }

  function setActual(): void {
    const board = currentBoard();
    if (!board) return;
    view = computeFitTransform(board, 1);
    applyTransform();
  }

  function handleKey(ev: KeyboardEvent): boolean {
    if (!openState) return false;
    if (ev.key === "Escape") {
      ev.preventDefault();
      close();
      return true;
    }
    const target = ev.target as { tagName?: string; isContentEditable?: boolean } | null;
    const tag = (target?.tagName || "").toUpperCase();
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target?.isContentEditable) {
      return false;
    }
    if (ev.metaKey || ev.ctrlKey || ev.altKey) return false;
    if (ev.key === "0") {
      ev.preventDefault();
      reset();
      return true;
    }
    if (ev.key === "+" || ev.key === "=") {
      ev.preventDefault();
      zoomBy(1.25);
      return true;
    }
    if (ev.key === "-" || ev.key === "_") {
      ev.preventDefault();
      zoomBy(0.8);
      return true;
    }
    if (ev.key === "ArrowLeft") {
      ev.preventDefault();
      step(-1);
      return true;
    }
    if (ev.key === "ArrowRight") {
      ev.preventDefault();
      step(1);
      return true;
    }
    return false;
  }

  function onMeasuredHeight(boardId: string, _height: number): void {
    if (!openState || currentId !== boardId) return;
    const board = currentBoard();
    if (board && !board.isImage) {
      syncSurfaceSize(board);
    }
  }

  return {
    open,
    close,
    isOpen: () => openState,
    step,
    zoomBy,
    reset,
    setFit,
    setActual,
    handleKey,
    syncLang,
    onMeasuredHeight,
    getFrame: () => frameEl,
    getCurrentBoardId: () => currentId,
  };
}
