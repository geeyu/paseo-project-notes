import { type Comment, effectiveDesignArchetype, isOpen } from "../../shared/canvas/design";
import type { ArtboardView, DesignView } from "../../shared/canvas/rpc";
import { type LinkTitle, type Pin, PROTOCOL_MARK, type RuntimeCommand } from "../../shared/canvas/runtime-protocol";
import { overrides } from "../../shared/canvas/tweaks";
import { COMPARE_OPACITIES } from "../../shared/canvas/view";
import {
  createCanvasDom,
  type AgentStatus,
  type Board,
  type CanvasApi,
  type CanvasHandle,
  type CanvasOptions as BaseCanvasOptions,
  type DesignList,
  type Translate,
} from "./canvas-dom";
import { createCanvasHistory } from "./canvas-history";
import {
  bindCanvasInteractions,
  createCanvasFloatingControls,
  type ActiveCanvasMode,
  type CanvasInteractionsController,
} from "./canvas-interactions";
import { createCanvasMenu } from "./canvas-menu";
import { createCanvasMinimap, type CanvasMinimapController } from "./canvas-minimap";
import { createCanvasPopover } from "./canvas-popover";
import { createCanvasStory } from "./canvas-story";
import { createCanvasViewport } from "./canvas-viewport";
import { injectHead } from "./csp";
import { icon } from "./icons";
import { DEFAULT_PAGE_HEIGHT, MAX_PAGE_HEIGHT } from "./layout";
import { createPresentationInk } from "./presentation-ink";
import type { BuildSrcdoc } from "./runtime";
import { updateEdgesForBoard } from "./spatial-flow";
import { applyTheme, CANVAS_CSS } from "./styles";
import { describeError } from "./types";

export interface CanvasOptions extends BaseCanvasOptions {
  /**
   * Builds the sandboxed iframe `srcdoc` document (CSP + runtime script + page HTML).
   * Injected by the desktop host chunk so the lazy canvas chunk avoids duplicating the desktop iframe runtime.
   */
  buildSrcdoc?: BuildSrcdoc;
}

export type MountCanvasOptions = CanvasOptions;

export type { AgentStatus, CanvasApi, CanvasHandle, DesignList, Translate };

function isDarkColor(color: string | undefined): boolean {
  if (!color) return false;
  const hex = color.trim().replace(/^#/, "");
  const full = hex.length === 3 ? hex.split("").map((c) => c + c).join("") : hex;
  if (!/^[0-9a-f]{6}$/i.test(full)) return false;
  const r = parseInt(full.slice(0, 2), 16);
  const g = parseInt(full.slice(2, 4), 16);
  const b = parseInt(full.slice(4, 6), 16);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b < 128;
}

export function mountCanvas(options: MountCanvasOptions): CanvasHandle {
  const { host, t, api } = options;
  const buildFrameSrcdoc: BuildSrcdoc = options.buildSrcdoc ?? ((html) => injectHead(html, ""));
  const doc = host.ownerDocument;
  const maybeWin = doc.defaultView;
  if (!maybeWin) throw new Error("The canvas needs a window");
  const win: Window & typeof globalThis = maybeWin;
  const dom = createCanvasDom(doc);
  let darkTheme = isDarkColor(options.theme.surface0);
  const { el } = dom;

  // ---- Structure (embedded workspace floating capsules) ------------------------------------

  const root = el("div", "dc-root dc-embedded-workspace");
  root.tabIndex = 0;
  root.dataset.testid = "design-canvas";
  const style = el("style");
  style.textContent = CANVAS_CSS;
  root.append(style);
  applyTheme(root, options.theme, options.fontSizes);

  let interactions: CanvasInteractionsController | null = null;

  const controls = createCanvasFloatingControls(dom, t, {
    onSetMode: (next) => setMode(next),
    onZoomStep: (delta) => viewportCtrl.zoomStep(delta),
    onFit: () => viewportCtrl.fit(),
    onReadableView: () => viewportCtrl.readableView(),
    onRestoreOverview: () => viewportCtrl.restoreOverview(),
    onToggleGuides: () => setGuides(!guides),
    onToggleGrayscale: () => setGrayscale(!grayscale),
    onToggleStory: () => storyCtrl.toggle(),
    onToggleInk: (tool) => interactions?.toggleInkTool(tool),
    onOpenShortcuts: () => menuCtrl.openShortcuts(),
  });

  const body = el("div", "dc-body");
  const viewport = el("div", "dc-viewport");
  const world = el("div", "dc-world");
  const edgesSvg = doc.createElementNS("http://www.w3.org/2000/svg", "svg");
  edgesSvg.setAttribute("class", "dc-edges");
  world.append(edgesSvg);
  viewport.append(
    world,
    controls.previewPill,
    controls.interactPill,
    controls.storyBar,
    controls.floatDock,
    controls.floatCamera,
    controls.floatInspect,
  );
  body.append(viewport);
  root.append(body);
  host.append(root);

  // ---- State -------------------------------------------------------------------------------

  let destroyed = false;
  let slug: string | null = options.initialSlug;
  let design: DesignView | null = null;
  let comments: Comment[] = [];
  const boards = new Map<string, Board>();
  const sentTweakVars = new Set<string>();
  let mode: ActiveCanvasMode = "comment";
  let preferredMode: ActiveCanvasMode = "comment";
  let readOnly = Boolean(options.readOnly);
  let guides = false;
  let grayscale = false;
  let agentStatus: AgentStatus = null;
  let interactHeld = false;
  let banner: HTMLDivElement | null = null;
  let toastTimer: ReturnType<typeof setTimeout> | null = null;
  let syncRetryTimer: ReturnType<typeof setTimeout> | null = null;
  let pendingSyncDesign: DesignView | null = null;

  const roReject = () => Promise.reject(new Error("Canvas is read-only"));
  const guardedApi: CanvasApi = {
    ...api,
    addComment: (...a) => (readOnly ? roReject() : api.addComment(...a)),
    updateComment: (...a) => (readOnly ? roReject() : api.updateComment(...a)),
    deleteComment: (...a) => (readOnly ? roReject() : api.deleteComment(...a)),
    markSent: (...a) => (readOnly ? roReject() : api.markSent(...a)),
    moveElement: (...a) => (readOnly ? roReject() : api.moveElement(...a)),
    editText: (...a) => (readOnly ? roReject() : api.editText(...a)),
    saveTweaks: (...a) => (readOnly ? roReject() : api.saveTweaks(...a)),
    moveArtboard: (...a) => (readOnly ? roReject() : api.moveArtboard(...a)),
  };

  // ---- Viewport-first lazy board hydration -------------------------------------------------
  const MAX_IDLE_HYDRATE_CONCURRENCY = 3;
  const hydratedBoards = new Set<string>();
  const loadingBoards = new Map<string, ReturnType<typeof setTimeout>>();
  const boardPlaceholders = new Map<string, HTMLDivElement>();
  let idleHydrateHandle: { kind: "idle" | "timeout"; id: number } | null = null;
  let hydrateDebounceTimer: ReturnType<typeof setTimeout> | null = null;

  function cancelIdleHydration(): void {
    if (!idleHydrateHandle) return;
    if (idleHydrateHandle.kind === "idle" && typeof win.cancelIdleCallback === "function") {
      win.cancelIdleCallback(idleHydrateHandle.id);
    } else {
      win.clearTimeout(idleHydrateHandle.id);
    }
    idleHydrateHandle = null;
  }

  function clearLoadingBoard(id: string): void {
    const timer = loadingBoards.get(id);
    if (timer) clearTimeout(timer);
    loadingBoards.delete(id);
  }

  function removePlaceholder(id: string): void {
    const ph = boardPlaceholders.get(id);
    if (ph) {
      ph.remove();
      boardPlaceholders.delete(id);
    }
  }

  function ensurePlaceholder(board: Board): void {
    let ph = boardPlaceholders.get(board.view.id);
    if (!ph) {
      ph = el("div", "dc-board-placeholder");
      ph.dataset.boardPlaceholder = board.view.id;
      Object.assign(ph.style, {
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        background: "var(--dc-surface, rgba(148, 163, 184, 0.12))",
        border: "1px solid var(--dc-border, rgba(148, 163, 184, 0.28))",
        borderRadius: "2px",
        color: "var(--dc-muted, #64748b)",
        fontSize: "13px",
        userSelect: "none",
      });
      ph.textContent = board.view.title;
      boardPlaceholders.set(board.view.id, ph);
      board.wrap.append(ph);
    }
    ph.style.width = `${board.view.width}px`;
    ph.style.height = `${board.height}px`;
  }

  function hydrateBoard(board: Board): void {
    const id = board.view.id;
    if (hydratedBoards.has(id)) return;
    hydratedBoards.add(id);
    removePlaceholder(id);
    loadFrame(board);
    if (board.frame) {
      clearLoadingBoard(id);
      // Fallback release after 4s so an errored/slow iframe never stalls the idle hydration queue.
      const timeout = setTimeout(() => {
        loadingBoards.delete(id);
        scheduleIdleHydration();
      }, 4000);
      loadingBoards.set(id, timeout);
    }
  }

  function scheduleIdleHydration(): void {
    if (destroyed || idleHydrateHandle) return;
    let hasUnloaded = false;
    for (const id of boards.keys()) {
      if (!hydratedBoards.has(id)) {
        hasUnloaded = true;
        break;
      }
    }
    if (!hasUnloaded) return;
    const runBatch = () => {
      idleHydrateHandle = null;
      if (destroyed) return;
      const available = MAX_IDLE_HYDRATE_CONCURRENCY - loadingBoards.size;
      if (available <= 0) return;
      const view = viewportCtrl.getView();
      const { width: vpW, height: vpH } = viewportCtrl.viewportSize();
      const cx = vpW > 0 && view.zoom > 0 ? (vpW / 2 - view.x) / view.zoom : 0;
      const cy = vpH > 0 && view.zoom > 0 ? (vpH / 2 - view.y) / view.zoom : 0;
      const pending: Array<{ board: Board; dist: number }> = [];
      for (const [id, board] of boards) {
        if (hydratedBoards.has(id)) continue;
        const p = board.placed;
        const dist = p ? Math.hypot(p.x + p.width / 2 - cx, p.y + p.height / 2 - cy) : Infinity;
        pending.push({ board, dist });
      }
      pending.sort((a, b) => a.dist - b.dist);
      for (const item of pending.slice(0, available)) {
        hydrateBoard(item.board);
      }
      if (pending.length > available) scheduleIdleHydration();
    };
    if (typeof win.requestIdleCallback === "function") {
      const id = win.requestIdleCallback(runBatch, { timeout: 300 });
      idleHydrateHandle = { kind: "idle", id };
    } else {
      const id = win.setTimeout(runBatch, 120);
      idleHydrateHandle = { kind: "timeout", id };
    }
  }

  function hydrateVisibleBoards(priorityBoardId?: string): void {
    if (destroyed) return;
    if (priorityBoardId) {
      const priority = boards.get(priorityBoardId);
      if (priority) hydrateBoard(priority);
    }
    if (boards.size <= 4) {
      for (const board of boards.values()) hydrateBoard(board);
      return;
    }
    const { width: vpW, height: vpH } = viewportCtrl.viewportSize();
    if (vpW <= 0 || vpH <= 0) {
      let immediate = 0;
      for (const board of boards.values()) {
        if (immediate < 4) {
          hydrateBoard(board);
          immediate += 1;
        }
      }
      scheduleIdleHydration();
      return;
    }
    const view = viewportCtrl.getView();
    const z = Math.max(0.05, view.zoom);
    const padX = vpW / z;
    const padY = vpH / z;
    const left = -view.x / z - padX;
    const top = -view.y / z - padY;
    const right = (vpW - view.x) / z + padX;
    const bottom = (vpH - view.y) / z + padY;

    for (const [id, board] of boards) {
      if (hydratedBoards.has(id)) continue;
      const placed = board.placed;
      if (!placed) continue;
      const intersects =
        placed.x + placed.width >= left &&
        placed.x <= right &&
        placed.y + placed.height >= top &&
        placed.y <= bottom;
      if (intersects) hydrateBoard(board);
    }
    scheduleIdleHydration();
  }

  function scheduleVisibleHydration(): void {
    if (hydrateDebounceTimer) clearTimeout(hydrateDebounceTimer);
    hydrateDebounceTimer = setTimeout(() => {
      hydrateDebounceTimer = null;
      hydrateVisibleBoards();
    }, 80);
  }

  // ---- Core helpers ------------------------------------------------------------------------

  function notifyActiveArtboard(artboardId: string): void {
    options.onActiveArtboardChange?.(artboardId);
  }

  function toast(message: string): void {
    root.querySelector(".dc-toast")?.remove();
    const node = el("div", "dc-toast", message);
    root.append(node);
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => node.remove(), 3500);
  }

  function fail(error: unknown): void {
    toast(t("error", { error: describeError(error) }));
  }

  function post(board: Board, message: RuntimeCommand): void {
    board.frame?.contentWindow?.postMessage({ mark: PROTOCOL_MARK, ...message }, "*");
  }

  function broadcast(message: RuntimeCommand): void {
    for (const board of boards.values()) if (board.ready) post(board, message);
  }

  function sendTweaks(board?: Board): void {
    const vars: Record<string, string> = Object.fromEntries([...sentTweakVars].map((name) => [name, ""]));
    Object.assign(vars, overrides(design?.manifest?.tweaks ?? [], design?.tweakValues ?? {}));
    for (const name of Object.keys(vars)) sentTweakVars.add(name);
    if (Object.keys(vars).length === 0) return;
    if (board) post(board, { type: "tweaks", vars });
    else broadcast({ type: "tweaks", vars });
  }

  // ---- Sub-controllers ---------------------------------------------------------------------

  let minimapCtrl: CanvasMinimapController | null = null;

  const viewportCtrl = createCanvasViewport({
    win, root, viewport, world, boards, api: guardedApi, t,
    zoomLabel: controls.zoomLabel,
    readableButton: controls.readableButton,
    overviewButton: controls.overviewButton,
    isDestroyed: () => destroyed,
    isReadOnly: () => readOnly,
    getSlug: () => slug,
    getDesign: () => design,
    broadcast,
    hasOpenPopover: () => popoverCtrl.isOpen(),
    closePopover: () => popoverCtrl.close(),
    positionPopover: () => popoverCtrl.position(),
    onViewChange() {
      minimapCtrl?.renderViewport();
      scheduleVisibleHydration();
    },
    onAfterLayout() {
      for (const [id, board] of boards) {
        const ph = boardPlaceholders.get(id);
        if (ph && board.placed) {
          ph.style.width = `${board.placed.width}px`;
          ph.style.height = `${board.placed.height}px`;
        }
      }
      storyCtrl.renderEdges();
      if (storyCtrl.isActive()) storyCtrl.renderBar();
      minimapCtrl?.renderBoards();
      minimapCtrl?.renderViewport();
      hydrateVisibleBoards();
    },
    onBoardDragMove(boardId) {
      const connections = design?.manifest?.connections ?? [];
      if (connections.length > 0) {
        const rects = new Map<string, { x: number; y: number; width: number; height: number }>();
        for (const [id, b] of boards) if (b.placed) rects.set(id, b.placed);
        if (!updateEdgesForBoard(edgesSvg, rects, connections, boardId)) {
          storyCtrl.renderEdges();
        }
      }
      minimapCtrl?.renderBoards();
      minimapCtrl?.renderViewport();
    },
    onViewportShow() {
      hydrateVisibleBoards();
    },
    recordArtboardMove: (boardId, before, after) => history.recordArtboardMove(boardId, before, after),
    toast,
  });

  minimapCtrl = createCanvasMinimap({
    doc, boards,
    getView: () => viewportCtrl.getView(),
    viewportSize: () => viewportCtrl.viewportSize(),
    setView: (next, byUser) => viewportCtrl.setView(next, byUser),
    ariaLabel: t("minimapToggle"),
  });
  minimapCtrl.setOpen(true);
  controls.minimapButton.classList.toggle("dc-on", minimapCtrl.isOpen());
  controls.minimapButton.setAttribute("aria-pressed", String(minimapCtrl.isOpen()));
  viewport.append(minimapCtrl.element);

  const storyCtrl = createCanvasStory({
    doc, dom, t, edgesSvg, boards, darkTheme,
    storyBar: controls.storyBar,
    storyButton: controls.storyButton,
    getDesign: () => design,
    viewportSize: () => viewportCtrl.viewportSize(),
    contentBounds: () => viewportCtrl.contentBounds(),
    boardCameraFor: (boardId) => viewportCtrl.boardCameraFor(boardId),
    animateView: (target, durationMs) => viewportCtrl.animateView(target, durationMs),
    focusBoard: (boardId) => {
      notifyActiveArtboard(boardId);
      viewportCtrl.focusBoard(boardId);
    },
  });

  const popoverCtrl = createCanvasPopover({
    viewport, dom, t, api: guardedApi, boards,
    getSlug: () => slug,
    getComments: () => comments,
    setComments(next) { comments = next; },
    viewportSize: () => viewportCtrl.viewportSize(),
    toScreen: (boardId, rect) => viewportCtrl.toScreen(boardId, rect),
    post, broadcast, sendPins, refreshComments, fail,
  });

  const menuCtrl = createCanvasMenu({ root, dom, t, isDestroyed: () => destroyed });

  const history = createCanvasHistory({
    api: guardedApi, t, boards, getSlug: () => slug, post, toast, loadDesign,
    setBoardPosition: viewportCtrl.setBoardPosition, isDestroyed: () => destroyed,
  });

  const ink = createPresentationInk(viewport, doc, {
    onChange() { interactions?.renderInkBar(); },
  });

  // ---- Boards ------------------------------------------------------------------------------

  function compareImage(artboard: ArtboardView): ArtboardView | null {
    if (artboard.kind === "image") return null;
    return design?.artboards.find((candidate) => candidate.kind === "image" && candidate.pairWith === artboard.id) ?? null;
  }

  function refreshCompare(board: Board): void {
    const src = compareImage(board.view)?.image ?? null;
    if (src !== board.compareSource) {
      board.compareSource = src;
      board.compare = 0;
    }
    if (!src) {
      board.overlay?.remove();
      board.overlay = null;
      return;
    }
    let overlay = board.overlay;
    if (!overlay) {
      overlay = el("img", "dc-board-compare-layer");
      overlay.alt = "";
      overlay.draggable = false;
      overlay.dataset.testid = "compare-overlay";
      board.overlay = overlay;
      board.wrap.append(overlay);
    }
    if (overlay.getAttribute("src") !== src) overlay.src = src;
    overlay.hidden = board.compare === 0;
    overlay.style.opacity = String(COMPARE_OPACITIES[board.compare] ?? 0);
  }

  function boardLabel(board: Board): void {
    const { view: artboard } = board;
    board.label.innerHTML = "";
    const size = artboard.height ? `${artboard.width} × ${artboard.height}` : `${artboard.width}`;
    board.label.append(el("b", "", artboard.title), el("span", "", size));
    if (artboard.group) board.label.append(el("span", "", artboard.group));
    if (artboard.note) board.label.append(el("span", "dc-board-note", artboard.note));
    if (!compareImage(artboard)) return;
    const step = board.compare;
    const toggle = el("button", "dc-board-compare-toggle");
    toggle.type = "button";
    toggle.dataset.testid = "compare-toggle";
    toggle.classList.toggle("dc-on", step > 0);
    toggle.innerHTML = icon("layers");
    toggle.append(doc.createTextNode(step === 0 ? t("compare") : `${t("compare")} ${Math.round(COMPARE_OPACITIES[step]! * 100)}%`));
    toggle.addEventListener("pointerdown", (event) => {
      event.stopPropagation();
      notifyActiveArtboard(board.view.id);
    });
    toggle.addEventListener("click", (event) => {
      event.stopPropagation();
      notifyActiveArtboard(board.view.id);
      board.compare = (board.compare + 1) % COMPARE_OPACITIES.length;
      refreshCompare(board);
      boardLabel(board);
    });
    board.label.append(toggle);
  }

  function showBoardError(board: Board, title: string, detail: string | null): void {
    board.frame?.remove(); board.frame = null;
    board.picture?.remove(); board.picture = null;
    board.overlay?.remove(); board.overlay = null;
    board.ready = false;
    const error = el("div", "dc-board-error");
    error.append(el("strong", "dc-board-error-title", title));
    if (detail) error.append(el("span", "dc-board-error-detail", detail));
    board.error = error;
    board.wrap.append(error);
  }

  function loadFrame(board: Board): void {
    board.error?.remove();
    board.error = null;
    const { view: artboard } = board;
    if (artboard.kind === "image") {
      const src = artboard.image;
      if (!src) { showBoardError(board, t("imageMissing"), null); return; }
      board.frame?.remove(); board.frame = null; board.ready = false;
      let picture = board.picture;
      if (!picture) {
        const created = el("img", "dc-board-image");
        created.alt = artboard.title;
        created.draggable = false;
        created.addEventListener("load", () => {
          if (board.picture !== created || board.view.height || created.naturalWidth <= 0) return;
          const height = Math.min(MAX_PAGE_HEIGHT, Math.max(120, Math.round((board.view.width * created.naturalHeight) / created.naturalWidth)));
          if (Math.abs(height - board.height) < 1) return;
          board.height = height;
          viewportCtrl.queueLayout();
        });
        created.addEventListener("click", () => {
          notifyActiveArtboard(board.view.id);
          viewportCtrl.focusBoard(board.view.id);
        });
        board.picture = created;
        board.wrap.append(created);
        picture = created;
      }
      picture.style.width = `${artboard.width}px`;
      if (artboard.height) picture.style.height = `${artboard.height}px`;
      if (picture.getAttribute("src") !== src) picture.src = src;
      return;
    }
    board.picture?.remove(); board.picture = null;
    if (artboard.html === null) { showBoardError(board, t("pageMissing"), board.view.error); return; }
    if (!board.frame) {
      const frame = el("iframe", "dc-board-frame");
      frame.setAttribute("sandbox", "allow-scripts allow-modals");
      frame.title = board.view.title;
      frame.style.width = `${board.view.width}px`;
      board.frame = frame;
      board.wrap.append(frame);
    }
    board.ready = false;
    board.frame.srcdoc = buildFrameSrcdoc(artboard.html);
  }

  function createBoard(artboard: ArtboardView): Board {
    const wrap = el("div", "dc-board");
    wrap.dataset.board = artboard.id;
    const label = el("div", "dc-board-label");
    wrap.append(label);
    world.append(wrap);
    const board: Board = {
      view: artboard, wrap, label, frame: null, picture: null, overlay: null,
      compareSource: null, compare: 0, error: null, height: artboard.height ?? DEFAULT_PAGE_HEIGHT,
      ready: false, placed: null, selfVersion: null, writing: Promise.resolve(), editing: false,
    };
    wrap.addEventListener("pointerdown", () => notifyActiveArtboard(board.view.id));
    label.addEventListener("pointerdown", (event) => {
      notifyActiveArtboard(board.view.id);
      viewportCtrl.startBoardDrag(board, event);
    });
    boardLabel(board);
    ensurePlaceholder(board);
    return board;
  }

  function syncBoards(next: DesignView): boolean {
    let structureChanged = false;
    const wanted = new Set(next.artboards.map((artboard) => artboard.id));
    for (const [id, board] of boards) {
      if (!wanted.has(id)) {
        clearLoadingBoard(id);
        hydratedBoards.delete(id);
        removePlaceholder(id);
        board.wrap.remove();
        boards.delete(id);
        structureChanged = true;
      }
    }
    for (const artboard of next.artboards) {
      const existing = boards.get(artboard.id);
      if (!existing) { boards.set(artboard.id, createBoard(artboard)); structureChanged = true; continue; }
      const ours = existing.selfVersion !== null && artboard.version === existing.selfVersion;
      const reload = !ours && (existing.view.version !== artboard.version || existing.view.kind !== artboard.kind || existing.view.html !== artboard.html || existing.view.image !== artboard.image);
      const resized = existing.view.width !== artboard.width || existing.view.height !== artboard.height || existing.view.x !== artboard.x || existing.view.y !== artboard.y || existing.view.group !== artboard.group;
      const metaChanged = resized || reload || existing.view.title !== artboard.title || existing.view.note !== artboard.note || existing.view.pairWith !== artboard.pairWith;
      existing.view = artboard;
      if (metaChanged) { refreshCompare(existing); boardLabel(existing); }
      if (resized && existing.frame) existing.frame.style.width = `${artboard.width}px`;
      if (resized && existing.picture) existing.picture.style.width = `${artboard.width}px`;
      const ph = boardPlaceholders.get(artboard.id);
      if (ph && resized) ph.style.width = `${artboard.width}px`;
      if (artboard.height) existing.height = artboard.height;
      if (reload) {
        clearLoadingBoard(artboard.id);
        hydratedBoards.delete(artboard.id);
        if (existing.frame) {
          existing.frame.remove();
          existing.frame = null;
          existing.ready = false;
        }
        ensurePlaceholder(existing);
      }
      if (resized || reload) structureChanged = true;
    }
    if (structureChanged) viewportCtrl.queueLayout();
    hydrateVisibleBoards();
    return structureChanged;
  }

  function clearBoards(): void {
    cancelIdleHydration();
    if (hydrateDebounceTimer) { clearTimeout(hydrateDebounceTimer); hydrateDebounceTimer = null; }
    for (const id of [...loadingBoards.keys()]) clearLoadingBoard(id);
    hydratedBoards.clear();
    for (const ph of boardPlaceholders.values()) ph.remove();
    boardPlaceholders.clear();
    for (const board of boards.values()) {
      board.frame?.remove(); board.frame = null;
      board.picture?.remove(); board.picture = null;
      board.overlay?.remove(); board.overlay = null;
      board.wrap.remove();
    }
    boards.clear();
    popoverCtrl.close();
  }

  // ---- Pins & comments ---------------------------------------------------------------------

  function linkTitles(): LinkTitle[] {
    return (design?.artboards ?? []).flatMap((artboard) => [
      { file: artboard.file, title: artboard.title },
      { artboard: artboard.id, title: artboard.title },
    ]);
  }

  function sendPins(): void {
    const selectedId = popoverCtrl.getSelectedId();
    const open = comments.filter(isOpen);
    for (const board of boards.values()) {
      if (!board.ready) continue;
      const pins: Pin[] = open
        .filter((comment) => comment.anchor.artboardId === board.view.id)
        .map((comment) => ({
          id: comment.id, number: comment.number, status: comment.status,
          ...(comment.anchor.dcId ? { dcId: comment.anchor.dcId } : {}),
          path: comment.anchor.path, rect: comment.anchor.rect,
        }));
      post(board, { type: "pins", pins, selectedId });
    }
  }

  function refreshComments(): void {
    sendPins();
    popoverCtrl.syncAfterCommentsChange();
  }

  function revealComment(id: string, editing = false): void {
    const comment = comments.find((candidate) => candidate.id === id);
    if (!comment) return;
    const board = boards.get(comment.anchor.artboardId);
    if (!board?.placed) return;
    hydrateVisibleBoards(board.view.id);
    viewportCtrl.centerRect(board.view.id, comment.anchor.rect);
    if (!readOnly) popoverCtrl.open({ kind: "existing", id, boardId: board.view.id, viewport: comment.anchor.rect, editing });
  }

  // ---- Modes & overlays --------------------------------------------------------------------

  function togglePreview(): void {
    if (readOnly) return;
    setMode(mode === "preview" ? "comment" : "preview");
  }

  function syncInteractPill(): void {
    root.classList.toggle("dc-interact-hold", interactHeld);
    controls.interactPill.textContent = mode === "preview" ? t("presentAnnotatePill") : t("interactPill");
  }

  function setInteractHeld(next: boolean, notifyFrames = true): void {
    const effective = readOnly ? false : next;
    if (interactHeld === effective) return;
    interactHeld = effective;
    syncInteractPill();
    if (notifyFrames) broadcast({ type: "interact-hold", on: interactHeld });
  }

  function setMode(next: ActiveCanvasMode): void {
    if (!readOnly) preferredMode = next;
    mode = readOnly ? "preview" : next;
    root.dataset.mode = mode;
    syncInteractPill();
    for (const [name, node] of controls.tools) {
      node.classList.toggle("dc-on", name === mode);
      if (name === "comment") {
        node.disabled = readOnly;
        node.style.display = readOnly ? "none" : "";
      }
    }
    viewportCtrl.syncPanningClasses();
    broadcast({ type: "mode", mode });
  }

  function setReadOnly(next: boolean): void {
    const nextRo = Boolean(next);
    const initialized = root.dataset.readonly !== undefined;
    if (initialized && nextRo === readOnly) return;
    readOnly = nextRo;
    root.dataset.readonly = readOnly ? "1" : "0";
    controls.previewPill.hidden = readOnly;
    if (readOnly) {
      popoverCtrl.close();
      setInteractHeld(false);
      history.clear();
      setMode("preview");
    } else {
      setMode(preferredMode);
    }
    broadcast({ type: "host-options", metaAnnotate: !readOnly, hideProtoNav: effectiveDesignArchetype(design?.manifest) !== "ui" });
  }

  function setGuides(on: boolean): void {
    guides = on;
    controls.guidesButton.classList.toggle("dc-on", on);
    broadcast({ type: "guides", on });
  }

  function setGrayscale(on: boolean): void {
    grayscale = on;
    controls.grayscaleButton.classList.toggle("dc-on", on);
    controls.grayscaleButton.setAttribute("aria-pressed", String(on));
    root.classList.toggle("dc-grayscale", on);
  }

  // ---- Design lifecycle & banner -----------------------------------------------------------

  function showBanner(message: string | null, tone: "error" | "warn" = "error"): void {
    banner?.remove();
    banner = null;
    if (!message) return;
    banner = el("div", tone === "warn" ? "dc-banner dc-warn" : "dc-banner", message);
    banner.setAttribute("role", tone === "warn" ? "status" : "alert");
    viewport.append(banner);
  }

  async function selectDesign(next: string | null): Promise<void> {
    if (next === slug && design) return;
    history.clear();
    ink?.clear?.();
    if (syncRetryTimer) { clearTimeout(syncRetryTimer); syncRetryTimer = null; }
    pendingSyncDesign = null;
    slug = next;
    options.onSlugChange(next);
    design = null;
    comments = [];
    sentTweakVars.clear();
    clearBoards();
    viewportCtrl.resetForDesignSwitch();
    storyCtrl.resetForDesignSwitch();
    if (!next) return;
    await loadDesign();
  }

  function applyDesign(next: DesignView): void {
    if (destroyed || slug !== next.slug) return;
    const previous = design;
    design = next;
    comments = next.comments;
    showBanner(next.error ?? (next.commentsError ? `${t("comments")}: ${next.commentsError}` : null), next.error ? "error" : "warn");
    const tweaksChanged =
      !previous ||
      JSON.stringify(previous.tweakValues) !== JSON.stringify(next.tweakValues) ||
      JSON.stringify(previous.manifest?.tweaks ?? []) !== JSON.stringify(next.manifest?.tweaks ?? []);
    const boardsChanged = next.manifest ? syncBoards(next) : (clearBoards(), true);
    broadcast({ type: "host-options", metaAnnotate: !readOnly, hideProtoNav: effectiveDesignArchetype(next.manifest) !== "ui" });
    refreshComments();
    if (tweaksChanged || boardsChanged) sendTweaks();
  }

  function schedulePendingDesignSync(): void {
    if (syncRetryTimer || destroyed) return;
    syncRetryTimer = setTimeout(() => {
      syncRetryTimer = null;
      if (destroyed || !pendingSyncDesign) return;
      if (popoverCtrl.isEditing() || [...boards.values()].some((board) => board.editing)) {
        schedulePendingDesignSync();
        return;
      }
      const next = pendingSyncDesign;
      pendingSyncDesign = null;
      if (next.slug === slug && next.version !== design?.version) applyDesign(next);
    }, 1000);
  }

  async function loadDesign(): Promise<void> {
    if (!slug) return;
    const wanted = slug;
    try {
      const next = await api.getDesign(wanted);
      if (destroyed || slug !== wanted) return;
      applyDesign(next);
    } catch (error) {
      if (slug === wanted) showBanner(describeError(error));
    }
  }

  // ---- Wire interactions & boot ------------------------------------------------------------

  interactions = bindCanvasInteractions({
    win, doc, root, dom, t, boards, controls,
    viewportCtrl, minimapCtrl, storyCtrl, popoverCtrl, menuCtrl, history, ink,
    getDesign: () => design, isReadOnly: () => readOnly, getMode: () => mode, setMode, togglePreview,
    getGuides: () => guides, setGuides, getGrayscale: () => grayscale, setGrayscale,
    getInteractHeld: () => interactHeld, setInteractHeld,
    post, broadcast, linkTitles, sendTweaks, sendPins, toast,
    onTopEscape: options.onTopEscape,
    onEscape: options.onEscape,
    onCommandPalette: options.onCommandPalette,
    onActiveArtboardChange: notifyActiveArtboard,
    onBoardReady(board) {
      clearLoadingBoard(board.view.id);
      scheduleIdleHydration();
    },
  });

  setReadOnly(readOnly);
  if (!doc.activeElement || doc.activeElement === doc.body) root.focus({ preventScroll: true });
  viewportCtrl.applyView();
  if (options.initialDesign && options.initialDesign.slug === slug) applyDesign(options.initialDesign);
  else if (slug) void loadDesign();

  function renderStatus(): void {
    controls.status.innerHTML = "";
    if (agentStatus === "running" || agentStatus === "initializing") {
      controls.status.append(el("span", "dc-dot"), doc.createTextNode(t("agentWorking")));
    }
  }

  return {
    setTheme(colors, fontSizes) {
      applyTheme(root, colors, fontSizes);
      const nextDark = isDarkColor(colors.surface0);
      if (nextDark !== darkTheme) { darkTheme = nextDark; storyCtrl.setDarkTheme(darkTheme); }
    },
    setAgentStatus(next) { agentStatus = next; renderStatus(); },
    setReadOnly(next) { setReadOnly(next); },
    select(next) { void selectDesign(next); },
    expectNew() { /* No-op: DesktopWorkspace owns design list updates. */ },
    focusBoard(artboardId) {
      hydrateVisibleBoards(artboardId);
      viewportCtrl.focusBoard(artboardId);
    },
    revealComment(commentId) { revealComment(commentId); },
    syncComments(next) { comments = [...next]; refreshComments(); },
    syncDesign(next) {
      if (destroyed || next.slug !== slug || next.version === design?.version) return;
      if (popoverCtrl.isEditing() || [...boards.values()].some((board) => board.editing)) {
        pendingSyncDesign = next;
        schedulePendingDesignSync();
        return;
      }
      pendingSyncDesign = null;
      applyDesign(next);
    },
    destroy() {
      destroyed = true;
      interactions?.destroy();
      viewportCtrl.destroy();
      minimapCtrl?.destroy();
      ink.destroy();
      history.flushAll();
      if (toastTimer) clearTimeout(toastTimer);
      if (syncRetryTimer) clearTimeout(syncRetryTimer);
      pendingSyncDesign = null;
      clearBoards();
      design = null;
      comments = [];
      root.remove();
    },
  };
}
