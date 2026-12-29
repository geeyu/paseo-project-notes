import {
  createPresentationInk,
  INK_PALETTE,
  type PresentationInkController,
  type PresentationInkTool,
} from "../presentation-ink";
import { createShareDeckStage } from "./deck-stage";
import { createShareDemoController } from "./demo-controller";
import { createShareLightbox, type ShareLightboxController } from "./lightbox";
import { createSharePalette, type PaletteItem, type SharePaletteController } from "./palette";
import {
  CHECK_SVG,
  copyTextToClipboard,
  createShareRouter,
  getEl,
  requestFrameSize,
  resolveBoardTargetOf,
  type ShareBoardMeta,
  type ShareLang,
  type SharePayload,
  type ShareReportMeta,
  type ShareRuntimeHandle,
  type ShareState,
  type ShareViewKind,
  type ShareZoomMode,
} from "./router";
import { createShareSpatialController } from "./spatial-controller";

export {
  copyTextToClipboard,
  type ShareBoardMeta,
  type ShareLang,
  type SharePayload,
  type ShareReportMeta,
  type ShareRuntimeHandle,
  type ShareState,
  type ShareViewKind,
  type ShareZoomMode,
};

declare global {
  interface Window {
    __SHARE__?: SharePayload;
    __DC_SHARE_BOOT__?: () => ShareRuntimeHandle;
  }
}

export function dispatchShareOverlayKey(
  ev: KeyboardEvent,
  palette: Pick<SharePaletteController, "isPaletteOpen" | "isShortcutsOpen" | "handleKey"> | null,
  lightbox: Pick<ShareLightboxController, "handleKey"> | null,
): boolean {
  if (palette?.isPaletteOpen() || palette?.isShortcutsOpen()) {
    return palette.handleKey(ev);
  }
  if ((ev.metaKey || ev.ctrlKey) && !ev.altKey && (ev.key === "k" || ev.key === "K")) {
    return Boolean(palette?.handleKey(ev));
  }
  if (lightbox?.handleKey(ev)) return true;
  if (palette?.handleKey(ev)) return true;
  return false;
}

export function closeShareTopOverlay(
  palette: Pick<SharePaletteController, "closeOverlays"> | null,
  lightbox: Pick<ShareLightboxController, "isOpen" | "close"> | null,
): boolean {
  if (palette?.closeOverlays()) return true;
  if (lightbox?.isOpen()) {
    lightbox.close();
    return true;
  }
  return false;
}

function mountShareRuntime(): ShareRuntimeHandle {
  const data: SharePayload = window.__SHARE__ ?? {
    title: "",
    statusLabel: "",
    statusTone: "neutral",
    boards: [],
    reports: [],
  };
  const boards = data.boards ?? [];
  const reports = data.reports ?? [];
  const connections = data.connections ?? [];
  const explicitStoryOrder = data.storyOrder ?? [];

  const state: ShareState = {
    view: "deck",
    boardId: boards[0]?.id ?? null,
    reportId: null,
    zoom: "fit",
  };
  const measuredHeights: Record<string, number> = Object.create(null);

  let keyHandler: ((ev: KeyboardEvent) => void) | null = null;
  let palette: SharePaletteController | null = null;
  let lightbox: ShareLightboxController | null = null;
  let inkController: PresentationInkController | null = null;
  let inkStrokeCount = 0;
  let inkTool: PresentationInkTool = "off";
  let inkColor: string = INK_PALETTE[0];

  function bindFrameKeys(targetFrame: HTMLIFrameElement | null): void {
    if (!targetFrame || !keyHandler) return;
    try {
      targetFrame.contentWindow?.addEventListener("keydown", keyHandler);
    } catch {
      // Opaque sandboxed iframe.
    }
  }

  let deckStage!: ReturnType<typeof createShareDeckStage>;
  let demo!: ReturnType<typeof createShareDemoController>;
  let spatial!: ReturnType<typeof createShareSpatialController>;

  function syncInkButtons(): void {
    const btns = document.querySelectorAll<HTMLElement>("[data-ink-toggle]");
    for (let i = 0; i < btns.length; i += 1) {
      btns[i]!.classList.toggle("active", btns[i]!.getAttribute("data-ink-toggle") === inkTool);
    }
    const clears = document.querySelectorAll<HTMLElement>("[data-ink-clear]");
    for (let j = 0; j < clears.length; j += 1) {
      clears[j]!.hidden = inkStrokeCount === 0;
    }
    if (state.view === "spatial") spatial?.renderBar();
  }

  function setShareInk(next: PresentationInkTool): void {
    if (inkController) {
      inkController.setTool(next);
    } else {
      inkTool = next;
      syncInkButtons();
    }
  }

  function toggleShareInk(tool: "laser" | "pen"): void {
    setShareInk(inkTool === tool ? "off" : tool);
  }

  function clearShareInk(): void {
    if (inkController) {
      inkController.clear();
    } else {
      inkStrokeCount = 0;
      syncInkButtons();
    }
  }

  const inkOverlay = getEl<HTMLElement>("ink-overlay");
  if (inkOverlay) {
    inkController = createPresentationInk(inkOverlay, document, {
      onChange(next) {
        inkTool = next.tool;
        inkColor = next.color;
        inkStrokeCount = next.strokeCount;
        syncInkButtons();
      },
    });
  }

  const router = createShareRouter({
    data,
    boards,
    reports,
    connections,
    state,
    onBeforeShowView(view) {
      if (view !== "spatial") {
        spatial?.resetPointers();
        spatial?.suspendIframes();
      }
      if (view !== "demo" && view !== "spatial") {
        if (inkTool !== "off") setShareInk("off");
        if (inkStrokeCount > 0) clearShareInk();
      }
    },
    onSelectOverview: (pushHash) => deckStage.selectOverview(pushHash),
    onSelectDeck: (boardId, pushHash) => deckStage.selectDeck(boardId, pushHash),
    onSelectBoard: (id, pushHash) => deckStage.selectBoard(id, pushHash),
    onSelectDemo: (id, pushHash) => demo.selectDemo(id, pushHash),
    onSelectSpatial: (immersive, pushHash) => spatial.selectSpatial(immersive, pushHash),
    onSelectReport: (id, pushHash) => deckStage.selectReport(id, pushHash),
    onLangApplied() {
      deckStage?.syncLang();
      lightbox?.syncLang();
      palette?.syncLang();
      if (state.view === "spatial") spatial?.renderBar();
    },
  });

  deckStage = createShareDeckStage({
    data,
    boards,
    reports,
    state,
    measuredHeights,
    label: router.label,
    showView: (view) => router.showView(view),
    setHash: router.setHash,
    markActive: router.markActive,
    updateMobileBar: router.updateMobileBar,
    bindFrameKeys,
    openLightbox: (boardId) => lightbox?.open(boardId),
  });

  demo = createShareDemoController({
    boards,
    state,
    label: router.label,
    showView: (view) => router.showView(view),
    setHash: router.setHash,
    markActive: router.markActive,
    bindFrameKeys,
    onExitToDeck: (boardId) => deckStage.selectDeck(boardId, true),
  });

  spatial = createShareSpatialController({
    boards,
    connections,
    explicitStoryOrder,
    state,
    measuredHeights,
    label: router.label,
    showView: (view) => router.showView(view),
    setHash: router.setHash,
    markActive: router.markActive,
    bindFrameKeys,
    isDarkTheme: () => palette?.getTheme() === "dark",
    getInkState: () => ({ tool: inkTool, color: inkColor, strokeCount: inkStrokeCount }),
    toggleShareInk,
    setInkColor(hex) {
      inkColor = hex;
      inkController?.setColor(hex);
    },
    clearShareInk,
    onExitImmersive: (boardId) => deckStage.selectDeck(boardId, true),
  });

  function buildPaletteItems(): PaletteItem[] {
    const items: PaletteItem[] = [];
    for (let i = 0; i < boards.length; i += 1) {
      const b = boards[i]!;
      const seq = String(i + 1).padStart(2, "0");
      items.push({
        id: `board:${b.id}`,
        group: "board",
        title: b.displayTitle || b.title,
        subtitle: b.note || undefined,
        badge: seq,
        keywords: `${b.id} ${b.title} ${b.file}`,
        run: () => {
          if (state.view === "deck") {
            deckStage.scrollDeckToBoard(b.id, true);
            router.setHash(`#deck=${encodeURIComponent(b.id)}`);
          } else if (state.view === "demo") {
            demo.loadDemoBoard(b.id, true);
            router.setHash(`#demo=${encodeURIComponent(b.id)}`);
          } else if (state.view === "spatial") {
            spatial.handleSpatialNavBoard(b.id);
          } else {
            deckStage.selectBoard(b.id, true);
          }
        },
      });
    }
    const kindDict = data.reportKindLabels?.[router.getLang()] ?? {};
    for (const r of reports) {
      items.push({
        id: `report:${r.id}`,
        group: "report",
        title: r.title,
        badge: kindDict[r.kind] ?? r.kind,
        keywords: `${r.id} ${r.kind}`,
        run: () => deckStage.selectReport(r.id, true),
      });
    }
    items.push({
      id: "mode:overview",
      group: "mode",
      title: router.label("navOverview", "Overview & decisions"),
      shortcut: "1",
      run: () => deckStage.selectOverview(true),
    });
    if (boards.length) {
      items.push(
        { id: "mode:deck", group: "mode", title: router.label("modeDeck", "Deck"), shortcut: "2", run: () => deckStage.selectDeck(null, true) },
        { id: "mode:single", group: "mode", title: router.label("modeSingle", "Single"), shortcut: "3", run: () => deckStage.selectBoard(state.boardId ?? boards[0]!.id, true) },
        { id: "mode:demo", group: "mode", title: router.label("modeDemo", "Demo"), shortcut: "4", run: () => demo.selectDemo(state.boardId, true) },
        { id: "mode:spatial", group: "mode", title: router.label("modeSpatial", "Board"), shortcut: "5", run: () => spatial.selectSpatial(false, true) },
        { id: "action:lightbox", group: "action", title: router.label("lightboxOpen", "Inspect zoom"), shortcut: "Z", run: () => lightbox?.open(state.boardId ?? boards[0]?.id ?? null) },
      );
    }
    items.push(
      { id: "action:theme", group: "action", title: router.label("themeToggle", "Toggle light / dark theme"), shortcut: "T", run: () => palette?.toggleTheme() },
      { id: "action:lang", group: "action", title: router.label("langSwitchTitle", "Switch language"), run: () => router.setLang(router.getLang() === "en" ? "zh-CN" : "en", true) },
      { id: "action:shortcuts", group: "action", title: router.label("shortcutsTitle", "Keyboard shortcuts"), shortcut: "?", run: () => palette?.openShortcuts() },
    );
    if (deckStage.hasCommentsDrawer()) {
      items.push({ id: "action:comments", group: "action", title: router.label("comments", "Comments"), shortcut: "C", run: () => deckStage.toggleComments() });
    }
    return items;
  }

  lightbox = createShareLightbox({
    boards,
    label: router.label,
    getMeasuredHeight: (id) => measuredHeights[id] || 0,
    requestFrameSize,
    bindFrameKeys,
    onActiveBoardChange: (boardId) => {
      state.boardId = boardId;
      router.markActive();
      router.updateMobileBar();
    },
  });

  palette = createSharePalette({
    label: router.label,
    getItems: buildPaletteItems,
    onThemeChange: () => {
      if (spatial.isMounted()) spatial.renderEdges();
    },
  });

  router.initSavedLang();

  // ---- Global Delegated Click Wiring ------------------------------------------------------------
  document.addEventListener("click", (event) => {
    const raw = event.target instanceof Element ? event.target : null;
    if (!raw) return;

    spatial.onDocumentClick(raw);
    demo.onDocumentClick(raw);

    const commentFilterBtn = raw.closest<HTMLElement>("[data-comment-filter]");
    if (commentFilterBtn) {
      const filterVal = commentFilterBtn.getAttribute("data-comment-filter");
      if (filterVal === "all" || filterVal === "pending" || filterVal === "resolved") {
        deckStage.applyCommentFilter(filterVal);
      }
      return;
    }

    const inkToggleBtn = raw.closest<HTMLElement>("[data-ink-toggle]");
    if (inkToggleBtn) {
      const tool = inkToggleBtn.getAttribute("data-ink-toggle");
      if (tool === "laser" || tool === "pen") toggleShareInk(tool);
      return;
    }
    if (raw.closest("[data-ink-clear]")) {
      clearShareInk();
      return;
    }

    const target = raw.closest<HTMLElement>(
      "[data-goto], [data-zoom], [data-single-board], [data-copy-board], [data-lightbox-board], [data-card-zoom]",
    );
    if (!target) return;

    const lightboxBoard = target.getAttribute("data-lightbox-board");
    if (lightboxBoard) {
      lightbox?.open(lightboxBoard);
      return;
    }

    const cardZoomBoard = target.getAttribute("data-card-zoom");
    if (cardZoomBoard) {
      deckStage.toggleCardZoom(cardZoomBoard);
      return;
    }

    const copyBoard = target.getAttribute("data-copy-board");
    if (copyBoard) {
      if (target.dataset.copying === "1") return;
      target.dataset.copying = "1";
      const shareUrl = `${location.origin}${location.pathname}#deck=${encodeURIComponent(copyBoard)}`;
      void copyTextToClipboard(shareUrl).then((ok) => {
        if (ok) {
          const oldHtml = target.innerHTML;
          target.innerHTML = CHECK_SVG;
          target.classList.add("copied");
          window.setTimeout(() => {
            target.innerHTML = oldHtml;
            target.classList.remove("copied");
            delete target.dataset.copying;
          }, 1300);
        } else {
          const prevTitle = target.getAttribute("title") ?? "";
          target.setAttribute("title", router.label("copyFailed", "Copy failed"));
          window.setTimeout(() => {
            target.setAttribute("title", prevTitle);
            delete target.dataset.copying;
          }, 1800);
        }
      });
      return;
    }

    const singleBoard = target.getAttribute("data-single-board");
    if (singleBoard) {
      deckStage.selectBoard(singleBoard, true);
      return;
    }

    const zoom = target.getAttribute("data-zoom");
    if (zoom === "fit" || zoom === "actual") {
      deckStage.setZoom(zoom);
      return;
    }

    const kind = target.getAttribute("data-goto");
    const id = target.getAttribute("data-id") ?? "";
    const fromComments = deckStage.containsCommentTarget(target);
    if (kind === "overview") deckStage.selectOverview(true);
    else if (kind === "deck") deckStage.selectDeck(null, true);
    else if (kind === "single") deckStage.selectBoard(state.boardId ?? boards[0]?.id ?? "", true);
    else if (kind === "spatial") spatial.selectSpatial(false, true);
    else if (kind === "board") {
      if (state.view === "deck") {
        deckStage.scrollDeckToBoard(id, true);
        router.setHash(`#deck=${encodeURIComponent(id)}`);
      } else {
        deckStage.selectBoard(id, true);
      }
      deckStage.hideDrawersOnNav(fromComments);
    } else if (kind === "report") {
      deckStage.selectReport(id, true);
    }
  });

  function handleNavBoardInMode(matchedId: string): void {
    if (state.view === "demo") {
      demo.loadDemoBoard(matchedId, true);
      router.setHash(`#demo=${encodeURIComponent(matchedId)}`);
    } else if (state.view === "deck") {
      deckStage.scrollDeckToBoard(matchedId, true, false);
      router.setHash(`#deck=${encodeURIComponent(matchedId)}`);
    } else {
      deckStage.selectBoard(matchedId, true);
    }
  }

  function handleMeasuredHeight(boardId: string, height: number): boolean {
    const next = Math.min(24000, Math.max(120, Math.ceil(height)));
    if (measuredHeights[boardId] === next) return false;
    measuredHeights[boardId] = next;
    lightbox?.onMeasuredHeight(boardId, next);
    deckStage.onMeasuredHeight(boardId);
    return spatial.isMounted();
  }

  return {
    state,
    getLang: router.getLang,
    setLang: (next) => router.setLang(next, true),
    isInkActive: () => inkTool !== "off",
    hasInkStrokes: () => inkStrokeCount > 0,
    setShareInk,
    toggleShareInk,
    clearShareInk,
    isSpatialStoryActive: spatial.isStoryActive,
    startSpatialStory: spatial.startStory,
    exitSpatialStory: spatial.exitStory,
    stepSpatialStory: spatial.stepStory,
    fitSpatial: spatial.fitSpatial,
    selectOverview: deckStage.selectOverview,
    selectDeck: deckStage.selectDeck,
    selectBoard: deckStage.selectBoard,
    selectDemo: demo.selectDemo,
    selectSpatial: spatial.selectSpatial,
    layoutSpatialNode: spatial.layoutSpatialNode,
    resolveBoardTarget: (target) => resolveBoardTargetOf(boards, target),
    handleSpatialNavBoard: spatial.handleSpatialNavBoard,
    handleNavBoardInMode,
    handleMeasuredHeight,
    handleDemoStateUpdate: demo.handleDemoStateUpdate,
    toggleSidebar: deckStage.toggleSidebar,
    toggleComments: deckStage.toggleComments,
    setZoom: deckStage.setZoom,
    step: deckStage.step,
    hasBoards: () => boards.length > 0,
    firstBoardId: () => boards[0]?.id ?? null,
    hasCommentsDrawer: deckStage.hasCommentsDrawer,
    openLightbox: (boardId) => lightbox?.open(boardId ?? state.boardId ?? boards[0]?.id ?? null),
    closeLightbox: () => lightbox?.close(),
    isLightboxOpen: () => Boolean(lightbox?.isOpen()),
    openPalette: () => palette?.openPalette(),
    openShortcuts: () => palette?.openShortcuts(),
    toggleTheme: () => palette?.toggleTheme(),
    handleOverlayKey: (ev) => dispatchShareOverlayKey(ev, palette, lightbox),
    getLightboxFrame: () => lightbox?.getFrame() ?? null,
    closeOverlays() {
      if (closeShareTopOverlay(palette, lightbox)) return true;
      if (spatial.closeMoreIfOpen()) return true;
      if (demo.closeMoreIfOpen()) return true;
      return deckStage.closeDrawers();
    },
    getDemoFrame: demo.getDemoFrame,
    getStageFrame: deckStage.getStageFrame,
    bindKeyHandler(handler) {
      keyHandler = handler;
      document.addEventListener("keydown", handler);
      bindFrameKeys(deckStage.getStageFrame());
    },
    bootInitialRoute: router.bootInitialRoute,
  };
}

if (typeof window !== "undefined") {
  window.__DC_SHARE_BOOT__ = mountShareRuntime;
}
