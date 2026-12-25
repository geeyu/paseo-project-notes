import type { ArtboardConnection, Rect } from "../../../shared/canvas/design";
import {
  createPresentationInk,
  INK_PALETTE,
  type PresentationInkController,
  type PresentationInkTool,
} from "../presentation-ink";
import { computeStoryOrder, renderEdgesSvg } from "../spatial-flow";
import { escapeShareHtml, renderMarkdownToHtml } from "./markdown";

export type ShareLang = "zh-CN" | "en";
export type ShareViewKind = "overview" | "deck" | "board" | "report" | "demo" | "spatial";
export type ShareZoomMode = "fit" | "actual";

export interface ShareBoardMeta {
  id: string;
  file: string;
  title: string;
  displayTitle: string;
  src: string;
  isImage: boolean;
  width: number;
  height?: number;
  note: string;
  kind: string;
  x?: number;
  y?: number;
}

export interface ShareReportMeta {
  id: string;
  title: string;
  kind: string;
  format: "markdown" | "html" | "compare";
  content: string;
}

export interface SharePayload {
  title: string;
  lang?: ShareLang;
  statusState?: string;
  statusVersion?: string;
  statusLabel: string;
  statusTone: string;
  labels?: Record<ShareLang, Record<string, string>>;
  reportKindLabels?: Record<ShareLang, Record<string, string>>;
  boards: ShareBoardMeta[];
  connections?: ArtboardConnection[];
  storyOrder?: string[];
  reports: ShareReportMeta[];
}

export interface ShareState {
  view: ShareViewKind;
  boardId: string | null;
  reportId: string | null;
  zoom: ShareZoomMode;
}

interface ComparePair {
  matched?: boolean;
  title?: string;
  note?: string;
}

interface CompareChecklistItem {
  checked?: boolean;
  label?: string;
  evidence?: string;
}

interface CompareReportBody {
  verdict: "pass" | "pass_with_notes" | "blocked" | string;
  baselineVersion?: string;
  summary?: string;
  pairs?: ComparePair[];
  checklist?: CompareChecklistItem[];
}

interface SpatialNodeRecord {
  el: HTMLDivElement;
  label: HTMLDivElement;
  iframe: HTMLIFrameElement | null;
  image: HTMLImageElement | null;
}

export interface ShareRuntimeHandle {
  state: ShareState;
  getLang(): ShareLang;
  setLang(next: ShareLang): void;
  isInkActive(): boolean;
  hasInkStrokes(): boolean;
  setShareInk(tool: PresentationInkTool): void;
  toggleShareInk(tool: "laser" | "pen"): void;
  clearShareInk(): void;
  isSpatialStoryActive(): boolean;
  startSpatialStory(): void;
  exitSpatialStory(): void;
  stepSpatialStory(delta: number): void;
  fitSpatial(animate: boolean): void;
  selectOverview(pushHash: boolean): void;
  selectDeck(boardId: string | null, pushHash: boolean): void;
  selectBoard(id: string, pushHash: boolean): void;
  selectDemo(id: string | null, pushHash: boolean): void;
  selectSpatial(immersive: boolean, pushHash: boolean): void;
  layoutSpatialNode(boardId: string): void;
  resolveBoardTarget(target: string): string | null;
  handleSpatialNavBoard(matchedId: string): void;
  handleNavBoardInMode(matchedId: string): void;
  handleMeasuredHeight(boardId: string, height: number): boolean;
  handleDemoStateUpdate(nextState: Record<string, unknown>): void;
  toggleSidebar(): void;
  toggleComments(): void;
  setZoom(zoom: ShareZoomMode): void;
  step(delta: number): void;
  hasBoards(): boolean;
  firstBoardId(): string | null;
  hasCommentsDrawer(): boolean;
  closeOverlays(): boolean;
  getDemoFrame(): HTMLIFrameElement | null;
  getStageFrame(): HTMLIFrameElement | null;
  bindKeyHandler(handler: (ev: KeyboardEvent) => void): void;
  bootInitialRoute(): void;
}

declare global {
  interface Window {
    __SHARE__?: SharePayload;
    __DC_SHARE_BOOT__?: () => ShareRuntimeHandle;
  }
}

const SHARE_MARK = "design-share/1";
const LANG_STORAGE_KEY = "dc-share-lang";
const CHECK_SVG =
  '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>';

function fallbackCopyText(text: string): boolean {
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    ta.remove();
    return Boolean(ok);
  } catch {
    return false;
  }
}

export function copyTextToClipboard(text: string): Promise<boolean> {
  if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
    return navigator.clipboard.writeText(text).then(
      () => true,
      () => fallbackCopyText(text),
    );
  }
  return Promise.resolve(fallbackCopyText(text));
}

function getEl<T extends HTMLElement>(id: string): T | null {
  return document.getElementById(id) as T | null;
}

function findByAttr(attr: string, value: string): HTMLElement | null {
  const list = document.querySelectorAll<HTMLElement>(`[${attr}]`);
  for (let i = 0; i < list.length; i += 1) {
    if (list[i]!.getAttribute(attr) === value) return list[i]!;
  }
  return null;
}

function mountShareRuntime(): ShareRuntimeHandle {
  let isEmbedded = false;
  try {
    isEmbedded = window.self !== window.top;
  } catch {
    isEmbedded = true;
  }
  if (isEmbedded) document.documentElement.classList.add("kw-embed");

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

  let currentLang: ShareLang =
    data.lang === "en" || document.documentElement.lang === "en" ? "en" : "zh-CN";

  const getLabels = (): Record<string, string> =>
    data.labels?.[currentLang] ?? data.labels?.["zh-CN"] ?? {};

  const label = (key: string, fallback = ""): string => getLabels()[key] ?? fallback;

  const state: ShareState = {
    view: "deck",
    boardId: boards[0]?.id ?? null,
    reportId: null,
    zoom: "fit",
  };
  const measuredHeights: Record<string, number> = Object.create(null);

  const frame = getEl<HTMLIFrameElement>("stage-frame");
  const stageImage = getEl<HTMLImageElement>("stage-image");
  const frameScale = getEl<HTMLElement>("frame-scale");
  const stageWrap = getEl<HTMLElement>("stage-wrap");
  const canvasScroll = getEl<HTMLElement>("canvas-scroll");
  const deckView = getEl<HTMLElement>("view-deck");
  const deckTopBtn = getEl<HTMLButtonElement>("deck-top-btn");
  const hubBack = getEl<HTMLAnchorElement>("hub-back");
  const embedSeq = getEl<HTMLElement>("embed-seq");
  const embedLabel = getEl<HTMLElement>("embed-label");
  const modeOverviewBtn = getEl<HTMLButtonElement>("mode-overview");
  const modeDeckBtn = getEl<HTMLButtonElement>("mode-deck");
  const modeSingleBtn = getEl<HTMLButtonElement>("mode-single");
  const modeDemoBtn = getEl<HTMLButtonElement>("mode-demo");
  const modeSpatialBtn = getEl<HTMLButtonElement>("mode-spatial");
  const langToggleBtn = getEl<HTMLButtonElement>("lang-toggle");
  const spatialStage = getEl<HTMLElement>("spatial-stage");
  const spatialWorld = getEl<HTMLElement>("spatial-world");
  const spatialEdges = document.getElementById("spatial-edges") as SVGSVGElement | null;
  const spatialBar = getEl<HTMLElement>("spatial-bar");
  const inkOverlay = getEl<HTMLElement>("ink-overlay");
  const demoStage = getEl<HTMLElement>("demo-stage");
  const demoFrame = getEl<HTMLIFrameElement>("demo-frame");
  const demoImage = getEl<HTMLImageElement>("demo-image");
  const demoCapsule = getEl<HTMLElement>("demo-capsule");
  const demoExpand = getEl<HTMLButtonElement>("demo-expand");
  const demoBackBtn = getEl<HTMLButtonElement>("demo-back");
  const demoFwdBtn = getEl<HTMLButtonElement>("demo-fwd");
  const demoPicker = getEl<HTMLSelectElement>("demo-picker");
  const demoVpDesk = getEl<HTMLButtonElement>("demo-vp-desk");
  const demoVpMob = getEl<HTMLButtonElement>("demo-vp-mob");
  const demoReplayBtn = getEl<HTMLButtonElement>("demo-replay");
  const demoReducedBtn = getEl<HTMLButtonElement>("demo-reduced");
  const demoResetBtn = getEl<HTMLButtonElement>("demo-reset");
  const demoCopyBtn = getEl<HTMLButtonElement>("demo-copy");
  const demoCollapseBtn = getEl<HTMLButtonElement>("demo-collapse");
  const demoExitBtn = getEl<HTMLButtonElement>("demo-exit");
  const zoomControls = getEl<HTMLElement>("zoom-controls");
  const boardTitle = getEl<HTMLElement>("board-title");
  const boardNote = getEl<HTMLElement>("board-note");
  const boardPos = getEl<HTMLElement>("board-pos");
  const prevBtn = getEl<HTMLButtonElement>("prev-board");
  const nextBtn = getEl<HTMLButtonElement>("next-board");
  const mPrev = getEl<HTMLButtonElement>("m-prev");
  const mNext = getEl<HTMLButtonElement>("m-next");
  const mDir = getEl<HTMLButtonElement>("m-dir");
  const openBoard = getEl<HTMLAnchorElement>("open-board");
  const reportBody = getEl<HTMLElement>("report-body");
  const mobileDrawer = getEl<HTMLElement>("mobile-drawer");
  const commentsDrawer = getEl<HTMLElement>("comments-drawer");
  const commentsToggle = getEl<HTMLButtonElement>("comments-toggle");
  const zoomFit = getEl<HTMLButtonElement>("zoom-fit");
  const zoomActual = getEl<HTMLButtonElement>("zoom-actual");

  const demoStorageKey = `dc-demo-state:${location.pathname || "local"}`;
  let demoState: Record<string, unknown> = {};
  try {
    const savedDemo = window.sessionStorage?.getItem(demoStorageKey);
    if (savedDemo) {
      const parsed = JSON.parse(savedDemo) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        demoState = parsed as Record<string, unknown>;
      }
    }
  } catch {
    // Ignore storage access errors in opaque/sandboxed frames.
  }

  const demoMotion = { speed: 1, reduced: false };
  let demoHistory: string[] = [];
  let demoCursor = -1;
  let demoViewport: "desktop" | "mobile" = "desktop";
  let suppressSpyUntil = 0;
  let pendingDeckAnchor: string | null = null;
  let pendingDeckAnchorUntil = 0;
  let keyHandler: ((ev: KeyboardEvent) => void) | null = null;

  // Detect whether user navigated here from the share hub (never expose back button to guest shares).
  let canReturnToHub = false;
  if (/^https?:$/.test(location.protocol)) {
    const fromHub = new URLSearchParams(location.search).get("from") === "hub";
    let refSameHub = false;
    try {
      if (document.referrer) {
        const ru = new URL(document.referrer);
        const hubRoot = new URL("../../", location.href).pathname;
        const hubList = new URL("../", location.href).pathname;
        const rp = ru.pathname;
        const hubListNoSlash = hubList.endsWith("/") ? hubList.slice(0, -1) : hubList;
        refSameHub =
          ru.origin === location.origin &&
          (rp === hubRoot ||
            rp === `${hubRoot}index.html` ||
            rp === hubList ||
            rp === hubListNoSlash ||
            rp === `${hubList}index.html`);
      }
    } catch {
      // Ignore invalid referrer URLs.
    }
    canReturnToHub = fromHub || refSameHub;
    if (hubBack && canReturnToHub) {
      hubBack.hidden = false;
      if (isEmbedded) {
        hubBack.addEventListener("click", (ev) => {
          if (ev.button === 0 && !ev.metaKey && !ev.ctrlKey && !ev.shiftKey && !ev.altKey) {
            ev.preventDefault();
            location.replace("../../");
          }
        });
      }
    }
  }

  function postKeywayNav(): void {
    if (!isEmbedded) return;
    try {
      window.parent.postMessage(
        {
          type: "keyway:nav",
          title: data.title,
          subTitle: data.title,
          canBack: canReturnToHub,
          backLabel: label("hubBack", "Share Hub"),
          path: location.pathname,
        },
        location.origin,
      );
    } catch {
      // Ignore cross-origin embed host.
    }
  }

  if (isEmbedded) {
    try {
      window.parent.postMessage({ type: "keyway:ready" }, location.origin);
    } catch {
      // Ignore.
    }
    postKeywayNav();
    window.addEventListener("message", (ev) => {
      if (ev.origin !== location.origin || !ev.data || typeof ev.data !== "object") return;
      if ((ev.data as { type?: unknown }).type === "keyway:back" && canReturnToHub) {
        location.replace("../../");
      }
    });
  }

  function boardIndex(id: string | null): number {
    if (!id) return -1;
    for (let i = 0; i < boards.length; i += 1) {
      if (boards[i]!.id === id) return i;
    }
    return -1;
  }

  function currentBoard(): ShareBoardMeta | null {
    const idx = boardIndex(state.boardId);
    return idx >= 0 ? boards[idx]! : null;
  }

  function syncEmbedCrumb(): void {
    if (!embedSeq || !embedLabel) return;
    if (state.view === "overview") {
      embedSeq.textContent = "00";
      embedLabel.textContent = label("navOverview");
      return;
    }
    if (state.view === "report") {
      const found = reports.find((r) => r.id === state.reportId) ?? null;
      embedSeq.textContent = label("attachedReports");
      embedLabel.textContent = found ? found.title : label("attachedReports");
      return;
    }
    const idx = boardIndex(state.boardId);
    const board = idx >= 0 ? boards[idx] : boards[0];
    if (board) {
      const n = String(idx >= 0 ? idx + 1 : 1).padStart(2, "0");
      const total = String(boards.length).padStart(2, "0");
      embedSeq.textContent = `${n}/${total}`;
      embedLabel.textContent = board.displayTitle || board.title;
    }
  }

  function markActive(): void {
    const buttons = document.querySelectorAll<HTMLElement>("[data-goto]");
    for (let i = 0; i < buttons.length; i += 1) {
      const el = buttons[i]!;
      const kind = el.getAttribute("data-goto");
      const id = el.getAttribute("data-id");
      let active = false;
      if (kind === "overview") active = state.view === "overview";
      else if (kind === "deck") active = state.view === "deck";
      else if (kind === "single") active = state.view === "board";
      else if (kind === "board") active = (state.view === "board" || state.view === "deck") && id === state.boardId;
      else if (kind === "report") active = state.view === "report" && id === state.reportId;
      el.classList.toggle("active", active);
      if (el.getAttribute("role") === "tab") {
        el.setAttribute("aria-selected", active ? "true" : "false");
      }
    }
    modeOverviewBtn?.classList.toggle("active", state.view === "overview");
    modeDeckBtn?.classList.toggle("active", state.view === "deck");
    modeSingleBtn?.classList.toggle("active", state.view === "board");
    modeDemoBtn?.classList.toggle("active", state.view === "demo");
    modeSpatialBtn?.classList.toggle("active", state.view === "spatial");
    syncEmbedCrumb();
  }

  function updateMobileBar(): void {
    const idx = boardIndex(state.boardId);
    const inSlides = state.view === "board" || state.view === "deck";
    if (mPrev) mPrev.disabled = !inSlides || idx <= 0;
    if (mNext) mNext.disabled = !inSlides || idx < 0 || idx >= boards.length - 1;
    if (mDir) {
      let text = label("dirDown");
      if (inSlides && idx >= 0 && boards.length) {
        text = `${idx + 1}/${boards.length}${label("dirUpSuffix")}`;
      } else if (state.view === "report") {
        text = label("reportDirUp");
      } else {
        text = label("overviewDirUp");
      }
      mDir.textContent = text;
    }
  }

  function showView(view: ShareViewKind): void {
    state.view = view;
    if (view !== "demo" && view !== "spatial") {
      if (inkTool !== "off") setShareInk("off");
      if (inkStrokeCount > 0) clearShareInk();
    }
    const views = document.querySelectorAll<HTMLElement>(".view");
    for (let i = 0; i < views.length; i += 1) {
      views[i]!.classList.toggle("active", views[i]!.getAttribute("data-view") === view);
    }
    document.body.setAttribute("data-view", view);
    const isZoomable = view === "board" || view === "deck";
    if (zoomControls) zoomControls.hidden = !isZoomable;
    markActive();
    updateMobileBar();
  }

  function setHash(hash: string): void {
    if (!hash) return;
    try {
      history.replaceState(null, "", hash);
    } catch {
      location.hash = hash;
    }
  }

  function requestFrameSize(targetFrame?: HTMLIFrameElement | null): void {
    const f = targetFrame ?? frame;
    try {
      f?.contentWindow?.postMessage({ mark: SHARE_MARK, type: "ping" }, "*");
    } catch {
      // Ignore detached frame.
    }
  }

  function bindFrameKeys(targetFrame?: HTMLIFrameElement | null): void {
    const f = targetFrame ?? frame;
    if (!f || !keyHandler) return;
    try {
      f.contentWindow?.addEventListener("keydown", keyHandler);
    } catch {
      // Opaque sandboxed iframe.
    }
  }

  // ---- Presentation Ink (directly reusing ../presentation-ink.ts) -------------------------------
  let inkController: PresentationInkController | null = null;
  let inkStrokeCount = 0;
  let inkTool: PresentationInkTool = "off";
  let inkColor: string = INK_PALETTE[0];

  function syncInkButtons(): void {
    const btns = document.querySelectorAll<HTMLElement>("[data-ink-toggle]");
    for (let i = 0; i < btns.length; i += 1) {
      btns[i]!.classList.toggle("active", btns[i]!.getAttribute("data-ink-toggle") === inkTool);
    }
    const clears = document.querySelectorAll<HTMLElement>("[data-ink-clear]");
    for (let j = 0; j < clears.length; j += 1) {
      clears[j]!.hidden = inkStrokeCount === 0;
    }
    if (state.view === "spatial") renderSpatialBar();
  }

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

  // ---- Deck & Single Artboard Layout ------------------------------------------------------------
  function layoutDeckCard(board: ShareBoardMeta): void {
    const wrap = findByAttr("data-deck-wrap", board.id);
    const scaleBox = findByAttr("data-deck-scale", board.id);
    if (!wrap || !scaleBox) return;
    const width = board.width || 1440;
    const isPhone = width <= 520;
    if (board.isImage) {
      const img = wrap.querySelector<HTMLImageElement>("img.deck-image");
      if (!img) return;
      wrap.classList.toggle("actual", state.zoom === "actual");
      wrap.classList.toggle("phone", state.zoom !== "actual" && isPhone);
      if (state.zoom === "actual") {
        scaleBox.style.width = `${width}px`;
        scaleBox.style.height = "auto";
        img.style.width = `${width}px`;
      } else {
        scaleBox.style.width = isPhone ? `${Math.min(width, 390)}px` : "100%";
        scaleBox.style.height = "auto";
        img.style.width = "100%";
      }
      return;
    }
    const iframe = wrap.querySelector<HTMLIFrameElement>("iframe.deck-frame");
    if (!iframe) return;
    const baseHeight = board.height || (isPhone ? 844 : 760);
    const measured = measuredHeights[board.id] || 0;
    const height = Math.min(24000, Math.max(baseHeight, measured));
    if (state.zoom === "actual") {
      wrap.classList.remove("phone");
      wrap.classList.add("actual");
      const aw = `${width}px`;
      const ah = `${height}px`;
      if (iframe.style.width !== aw) iframe.style.width = aw;
      if (iframe.style.height !== ah) iframe.style.height = ah;
      if (iframe.style.transform !== "none") iframe.style.transform = "none";
      if (scaleBox.style.width !== aw) scaleBox.style.width = aw;
      if (scaleBox.style.height !== ah) scaleBox.style.height = ah;
      return;
    }
    const rect = wrap.getBoundingClientRect();
    const padX = isPhone ? 24 : 0;
    const availW = Math.max(240, Math.floor((rect.width || 960) - padX));
    const expandToFill = !isPhone && !board.height && availW > width;
    const renderW = expandToFill ? availW : width;
    const scale = Math.max(0.25, Math.min(1, availW / renderW));
    wrap.classList.remove("actual");
    wrap.classList.toggle("phone", isPhone);
    const rw = `${renderW}px`;
    const rh = `${height}px`;
    const tf = scale === 1 ? "none" : `scale(${scale})`;
    const sw = `${Math.round(renderW * scale)}px`;
    const sh = `${Math.round(height * scale)}px`;
    if (iframe.style.width !== rw) iframe.style.width = rw;
    if (iframe.style.height !== rh) iframe.style.height = rh;
    if (iframe.style.transform !== tf) iframe.style.transform = tf;
    if (scaleBox.style.width !== sw) scaleBox.style.width = sw;
    if (scaleBox.style.height !== sh) scaleBox.style.height = sh;
  }

  function layoutDeck(): void {
    if (state.view !== "deck") return;
    for (const board of boards) layoutDeckCard(board);
  }

  function scrollDeckToBoard(id: string, smooth: boolean, keepAnchored = false): void {
    const card = findByAttr("data-deck-board", id);
    if (!card) return;
    suppressSpyUntil = Date.now() + 650;
    if (keepAnchored) {
      pendingDeckAnchor = id;
      pendingDeckAnchorUntil = Date.now() + 1800;
    }
    state.boardId = id;
    markActive();
    updateMobileBar();
    if (typeof card.scrollIntoView === "function") {
      card.scrollIntoView({ behavior: smooth ? "smooth" : "auto", block: "start" });
    }
    card.classList.remove("flash");
    void card.offsetWidth;
    card.classList.add("flash");
    window.setTimeout(() => card.classList.remove("flash"), 700);
  }

  function resolveBoardTarget(target: string): string | null {
    if (!target) return null;
    if (boardIndex(target) >= 0) return target;
    const clean = String(target).replace(/^\.\//, "").split(/[?#]/)[0] ?? "";
    for (const board of boards) {
      const file = board.file || "";
      if (file === clean || file.split("/").pop() === clean) return board.id;
    }
    return null;
  }

  function selectDeck(boardId: string | null, pushHash: boolean): void {
    const targetId =
      boardId && boardIndex(boardId) >= 0
        ? boardId
        : state.boardId && boardIndex(state.boardId) >= 0
          ? state.boardId
          : boards[0]?.id ?? null;
    state.boardId = targetId;
    showView("deck");
    document.title = data.title;
    if (pushHash) setHash(targetId ? `#deck=${encodeURIComponent(targetId)}` : "#deck");
    layoutDeck();
    const deckFrames = document.querySelectorAll<HTMLIFrameElement>("iframe.deck-frame");
    for (let i = 0; i < deckFrames.length; i += 1) requestFrameSize(deckFrames[i]);
    if (boardId) scrollDeckToBoard(boardId, pushHash, !pushHash);
    if (mobileDrawer) mobileDrawer.hidden = true;
  }

  function layoutBoard(): void {
    const board = currentBoard();
    if (!board || state.view !== "board" || !stageWrap || !frameScale || !canvasScroll) return;
    const width = board.width || 1440;
    const isPhone = width <= 520;
    if (board.isImage && stageImage) {
      stageWrap.classList.toggle("actual", state.zoom === "actual");
      stageWrap.classList.toggle("phone", state.zoom !== "actual" && isPhone);
      if (state.zoom === "actual") {
        frameScale.style.width = `${width}px`;
        frameScale.style.height = "auto";
        stageImage.style.width = `${width}px`;
      } else {
        const imgRect = canvasScroll.getBoundingClientRect();
        const maxW = Math.max(200, Math.min(width, imgRect.width - (isPhone ? 24 : 40)));
        frameScale.style.width = `${Math.round(maxW)}px`;
        frameScale.style.height = "auto";
        stageImage.style.width = "100%";
      }
      return;
    }
    if (!frame) return;
    const baseHeight = board.height || (isPhone ? 844 : 900);
    const measured = measuredHeights[board.id] || 0;
    const height = Math.min(24000, Math.max(baseHeight, measured));
    if (state.zoom === "actual") {
      stageWrap.classList.remove("phone");
      stageWrap.classList.add("actual");
      frame.style.width = `${width}px`;
      frame.style.height = `${height}px`;
      frame.style.transform = "none";
      frameScale.style.width = `${width}px`;
      frameScale.style.height = `${height}px`;
      return;
    }
    const rect = canvasScroll.getBoundingClientRect();
    const padX = isPhone ? 24 : 40;
    const padY = 40;
    const availW = Math.max(200, rect.width - padX);
    const availH = Math.max(200, rect.height - padY);
    let scale = Math.min(1, availW / width);
    if (isPhone && height <= baseHeight + 24) scale = Math.min(scale, availH / height);
    scale = Math.max(scale, 0.25);
    stageWrap.classList.remove("actual");
    stageWrap.classList.toggle("phone", isPhone);
    frame.style.width = `${width}px`;
    frame.style.height = `${height}px`;
    frame.style.transform = scale === 1 ? "none" : `scale(${scale})`;
    frameScale.style.width = `${Math.round(width * scale)}px`;
    frameScale.style.height = `${Math.round(height * scale)}px`;
  }

  function setZoom(zoom: ShareZoomMode): void {
    state.zoom = zoom;
    zoomFit?.classList.toggle("active", zoom === "fit");
    zoomActual?.classList.toggle("active", zoom === "actual");
    layoutBoard();
    layoutDeck();
  }

  function selectBoard(id: string, pushHash: boolean): void {
    const idx = boardIndex(id);
    if (idx < 0) return;
    const board = boards[idx]!;
    state.boardId = id;
    showView("board");
    if (board.isImage && stageImage) {
      if (frame) frame.hidden = true;
      stageImage.hidden = false;
      stageImage.setAttribute("data-board-id", id);
      stageImage.alt = board.title;
      if (stageImage.getAttribute("src") !== board.src) stageImage.src = board.src;
    } else if (frame) {
      if (stageImage) stageImage.hidden = true;
      frame.hidden = false;
      if (frame.getAttribute("data-board-id") !== id) {
        frame.setAttribute("data-board-id", id);
        frame.src = board.src;
      } else {
        requestFrameSize();
      }
    }
    if (boardTitle) boardTitle.textContent = board.title;
    if (boardNote) boardNote.textContent = board.note || "";
    if (boardPos) boardPos.textContent = `${idx + 1} / ${boards.length}`;
    if (prevBtn) prevBtn.disabled = idx <= 0;
    if (nextBtn) nextBtn.disabled = idx >= boards.length - 1;
    if (openBoard) openBoard.href = board.src;
    document.title = `${board.title} · ${data.title}`;
    if (pushHash) setHash(`#board=${encodeURIComponent(id)}`);
    if (canvasScroll) {
      canvasScroll.scrollTop = 0;
      canvasScroll.scrollLeft = 0;
    }
    layoutBoard();
    if (mobileDrawer) mobileDrawer.hidden = true;
  }

  function step(delta: number): void {
    let idx = boardIndex(state.boardId);
    if (idx < 0 && boards.length) idx = 0;
    if ((state.view !== "board" && state.view !== "deck") || idx < 0) return;
    const next = idx + delta;
    if (next >= 0 && next < boards.length) {
      const nextBoard = boards[next]!;
      if (state.view === "deck") {
        scrollDeckToBoard(nextBoard.id, true);
        setHash(`#deck=${encodeURIComponent(nextBoard.id)}`);
      } else {
        selectBoard(nextBoard.id, true);
      }
    }
  }

  function selectOverview(pushHash: boolean): void {
    state.boardId = null;
    showView("overview");
    document.title = data.title;
    if (pushHash) setHash("#overview");
    if (mobileDrawer) mobileDrawer.hidden = true;
  }

  // ---- Attached Report Rendering (Markdown / HTML / Compare) ------------------------------------
  function renderCompare(body: CompareReportBody): string {
    const verdict =
      body.verdict === "pass"
        ? label("verdictPass")
        : body.verdict === "pass_with_notes"
          ? label("verdictNotes")
          : label("verdictBlocked");
    const tone =
      body.verdict === "pass" ? "tag-success" : body.verdict === "blocked" ? "tag-warning" : "tag";
    const parts: string[] = ['<div class="compare-wrap">'];
    parts.push(
      `<div class="panel"><div class="compare-head"><span class="tag ${tone}">${escapeShareHtml(verdict)}</span>${
        body.baselineVersion
          ? `<span class="muted">${escapeShareHtml(label("baselinePrefix"))}${escapeShareHtml(body.baselineVersion)}</span>`
          : ""
      }</div><p>${escapeShareHtml(body.summary ?? "")}</p></div>`,
    );
    if (body.pairs?.length) {
      parts.push(`<div class="panel"><h2>${escapeShareHtml(label("pairsTitle"))}</h2>`);
      for (const pair of body.pairs) {
        parts.push(
          `<div class="compare-check"><span class="compare-mark">${pair.matched ? "✓" : "✗"}</span><div><strong>${escapeShareHtml(pair.title ?? "")}</strong>${
            pair.note ? `<div class="muted">${escapeShareHtml(pair.note)}</div>` : ""
          }</div></div>`,
        );
      }
      parts.push("</div>");
    }
    if (body.checklist?.length) {
      parts.push(`<div class="panel"><h2>${escapeShareHtml(label("checklistTitle"))}</h2>`);
      for (const item of body.checklist) {
        parts.push(
          `<div class="compare-check"><span class="compare-mark">${item.checked ? "✓" : "○"}</span><div><strong>${escapeShareHtml(item.label ?? "")}</strong>${
            item.evidence ? `<div class="muted">${escapeShareHtml(item.evidence)}</div>` : ""
          }</div></div>`,
        );
      }
      parts.push("</div>");
    }
    parts.push("</div>");
    return parts.join("");
  }

  function renderReport(report: ShareReportMeta): void {
    if (!reportBody) return;
    reportBody.innerHTML = "";
    if (report.format === "html") {
      const frameEl = document.createElement("iframe");
      frameEl.className = "report-html-frame";
      frameEl.setAttribute("sandbox", "");
      frameEl.title = report.title;
      frameEl.srcdoc = report.content;
      reportBody.appendChild(frameEl);
      return;
    }
    if (report.format === "compare") {
      let parsed: CompareReportBody | null = null;
      try {
        parsed = JSON.parse(report.content) as CompareReportBody;
      } catch {
        parsed = null;
      }
      if (parsed && parsed.verdict) {
        const wrap = document.createElement("div");
        wrap.className = "compare-wrap";
        wrap.innerHTML = renderCompare(parsed);
        reportBody.appendChild(wrap);
        return;
      }
    }
    const article = document.createElement("article");
    article.className = "prose";
    article.innerHTML = renderMarkdownToHtml(report.content);
    reportBody.appendChild(article);
  }

  function selectReport(id: string, pushHash: boolean): void {
    const found = reports.find((r) => r.id === id) ?? null;
    if (!found) return;
    state.reportId = id;
    showView("report");
    renderReport(found);
    if (reportBody?.parentElement) reportBody.parentElement.scrollTop = 0;
    document.title = `${found.title} · ${data.title}`;
    if (pushHash) setHash(`#report=${encodeURIComponent(id)}`);
    if (mobileDrawer) mobileDrawer.hidden = true;
  }

  function toggleComments(): void {
    if (!commentsDrawer) return;
    commentsDrawer.hidden = !commentsDrawer.hidden;
    commentsToggle?.classList.toggle("active", !commentsDrawer.hidden);
  }

  function toggleSidebar(): void {
    document.body.classList.toggle("sidebar-collapsed");
    layoutBoard();
    layoutDeck();
  }

  // ---- Interactive Demo Mode --------------------------------------------------------------------
  function defaultDemoBoardId(): string | null {
    for (const board of boards) {
      if (!board.isImage && (board.id === "app" || board.file.toLowerCase() === "app.html")) {
        return board.id;
      }
    }
    for (const board of boards) {
      if (!board.isImage) return board.id;
    }
    return boards[0]?.id ?? null;
  }

  function persistDemoState(): void {
    try {
      window.sessionStorage?.setItem(demoStorageKey, JSON.stringify(demoState));
    } catch {
      // Ignore storage failures.
    }
  }

  function postDemoMotion(replay: boolean): void {
    try {
      demoFrame?.contentWindow?.postMessage(
        {
          mark: SHARE_MARK,
          type: "motion",
          speed: demoMotion.speed,
          reduced: demoMotion.reduced,
          replay,
        },
        "*",
      );
    } catch {
      // Ignore detached frame.
    }
  }

  function syncDemoControls(): void {
    if (demoBackBtn) demoBackBtn.disabled = demoCursor <= 0;
    if (demoFwdBtn) demoFwdBtn.disabled = demoCursor < 0 || demoCursor >= demoHistory.length - 1;
    if (demoPicker && state.boardId) demoPicker.value = state.boardId;
    demoStage?.classList.toggle("is-phone", demoViewport === "mobile");
    demoVpDesk?.classList.toggle("active", demoViewport === "desktop");
    demoVpMob?.classList.toggle("active", demoViewport === "mobile");
    const spdBtns = document.querySelectorAll<HTMLElement>("[data-demo-speed]");
    for (let i = 0; i < spdBtns.length; i += 1) {
      const v = Number(spdBtns[i]!.getAttribute("data-demo-speed"));
      spdBtns[i]!.classList.toggle("active", !demoMotion.reduced && v === demoMotion.speed);
    }
    demoReducedBtn?.classList.toggle("active", demoMotion.reduced);
  }

  function loadDemoBoard(id: string, recordHistory: boolean): void {
    const idx = boardIndex(id);
    if (idx < 0) return;
    const board = boards[idx]!;
    state.boardId = board.id;
    if (recordHistory) {
      demoHistory = demoHistory.slice(0, demoCursor + 1);
      if (demoHistory[demoHistory.length - 1] !== board.id) {
        demoHistory.push(board.id);
        demoCursor = demoHistory.length - 1;
      }
    }
    if (board.isImage && demoImage) {
      if (demoFrame) demoFrame.hidden = true;
      demoImage.hidden = false;
      demoImage.setAttribute("data-board-id", board.id);
      demoImage.alt = board.title;
      demoImage.src = board.src;
    } else if (demoFrame) {
      if (demoImage) demoImage.hidden = true;
      demoFrame.hidden = false;
      const payload = JSON.stringify({ mode: "demo", state: demoState, motion: demoMotion });
      const encoded =
        payload.length <= 24000
          ? `#dcShare=${encodeURIComponent(payload)}`
          : `#dcShare=${encodeURIComponent(JSON.stringify({ mode: "demo", motion: demoMotion }))}`;
      const baseSrc = String(board.src || "").split("#")[0] ?? "";
      demoFrame.setAttribute("data-board-id", board.id);
      demoFrame.name = `dcShare:${payload}`;
      demoFrame.src = baseSrc + encoded;
    }
    syncDemoControls();
    markActive();
  }

  function selectDemo(id: string | null, pushHash: boolean): void {
    const targetId = id && boardIndex(id) >= 0 ? id : defaultDemoBoardId();
    if (!targetId) return;
    if (demoPicker && !demoPicker.options.length) {
      for (const board of boards) {
        const opt = document.createElement("option");
        opt.value = board.id;
        opt.textContent = board.title;
        demoPicker.appendChild(opt);
      }
      if (boards.length <= 1) {
        demoPicker.hidden = true;
        if (demoBackBtn) demoBackBtn.hidden = true;
        if (demoFwdBtn) demoFwdBtn.hidden = true;
      }
    }
    showView("demo");
    loadDemoBoard(targetId, true);
    if (pushHash) setHash(`#demo=${encodeURIComponent(targetId)}`);
  }

  // ---- Infinite Spatial Whiteboard + Storytelling (reusing ../spatial-flow.ts) ------------------
  const spatialView: {
    x: number;
    y: number;
    zoom: number;
    animRaf: number;
    mounted: boolean;
    drag: { x: number; y: number; vx: number; vy: number; id: number } | null;
  } = { x: 48, y: 64, zoom: 0.55, animRaf: 0, mounted: false, drag: null };

  const spatialNodes = new Map<string, SpatialNodeRecord>();
  const spatialRects = new Map<string, Rect>();
  const spatialStory: {
    active: boolean;
    immersive: boolean;
    seq: string[];
    visited: string[];
    cursor: number;
    revealed: Set<string>;
    newestEdgeId: string | null;
  } = {
    active: false,
    immersive: false,
    seq: [],
    visited: [],
    cursor: 0,
    revealed: new Set<string>(),
    newestEdgeId: null,
  };

  function applySpatialTransform(): void {
    if (!spatialWorld) return;
    spatialWorld.style.transform = `translate(${spatialView.x}px,${spatialView.y}px) scale(${spatialView.zoom})`;
    const showLbl = spatialView.zoom >= 0.18;
    for (const board of boards) {
      const node = spatialNodes.get(board.id);
      if (node?.label) {
        node.label.style.transform = `scale(${showLbl ? 1 / spatialView.zoom : 1})`;
        node.label.style.opacity = showLbl ? "1" : "0";
      }
    }
  }

  function animateSpatialTo(target: { x: number; y: number; zoom: number }, animate: boolean): void {
    if (spatialView.animRaf) {
      cancelAnimationFrame(spatialView.animRaf);
      spatialView.animRaf = 0;
    }
    const reduced =
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (!animate || reduced) {
      spatialView.x = target.x;
      spatialView.y = target.y;
      spatialView.zoom = target.zoom;
      applySpatialTransform();
      return;
    }
    const sx = spatialView.x;
    const sy = spatialView.y;
    const sz = spatialView.zoom;
    const t0 = performance.now();
    const dur = 400;
    const tick = (now: number) => {
      const p = Math.min(1, (now - t0) / dur);
      const ease = 1 - Math.pow(1 - p, 3);
      spatialView.x = sx + (target.x - sx) * ease;
      spatialView.y = sy + (target.y - sy) * ease;
      spatialView.zoom = sz + (target.zoom - sz) * ease;
      applySpatialTransform();
      if (p < 1) spatialView.animRaf = requestAnimationFrame(tick);
      else spatialView.animRaf = 0;
    };
    spatialView.animRaf = requestAnimationFrame(tick);
  }

  function spatialBounds(): Rect {
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const board of boards) {
      const r = spatialRects.get(board.id);
      if (!r) continue;
      if (r.x < minX) minX = r.x;
      if (r.y - 44 < minY) minY = r.y - 44;
      if (r.x + r.width > maxX) maxX = r.x + r.width;
      if (r.y + r.height > maxY) maxY = r.y + r.height;
    }
    return Number.isFinite(minX)
      ? { x: minX, y: minY, width: Math.max(1, maxX - minX), height: Math.max(1, maxY - minY) }
      : { x: 0, y: 0, width: 1200, height: 800 };
  }

  function fitSpatial(animate: boolean): void {
    if (!spatialStage) return;
    const rect = spatialStage.getBoundingClientRect();
    const vw = Math.max(320, rect.width || window.innerWidth);
    const vh = Math.max(320, rect.height || window.innerHeight);
    const b = spatialBounds();
    const pad = 64;
    const z = Math.max(0.08, Math.min(1, Math.min((vw - pad * 2) / b.width, (vh - pad * 2) / b.height)));
    animateSpatialTo(
      { zoom: z, x: (vw - b.width * z) / 2 - b.x * z, y: (vh - b.height * z) / 2 - b.y * z },
      animate,
    );
  }

  function focusSpatialNode(id: string, animate: boolean): void {
    const r = spatialRects.get(id);
    if (!spatialStage || !r) return;
    const rect = spatialStage.getBoundingClientRect();
    const vw = Math.max(320, rect.width || window.innerWidth);
    const vh = Math.max(320, rect.height || window.innerHeight);
    const padX = 76;
    const padY = 88;
    const z = Math.max(
      0.24,
      Math.min(1.05, Math.min((vw - padX * 2) / r.width, (vh - padY * 2) / Math.min(r.height, 920))),
    );
    animateSpatialTo(
      {
        zoom: z,
        x: (vw - r.width * z) / 2 - r.x * z,
        y: Math.max(44, (vh - Math.min(r.height, 920) * z) / 2) - r.y * z,
      },
      animate,
    );
  }

  function renderSpatialEdges(): void {
    const activeId = spatialStory.active ? (spatialStory.visited[spatialStory.cursor] ?? null) : null;
    for (const board of boards) {
      const nd = spatialNodes.get(board.id);
      if (!nd) continue;
      nd.el.classList.toggle("is-hidden", spatialStory.active && !spatialStory.revealed.has(board.id));
      nd.el.classList.toggle("is-active", spatialStory.active && board.id === activeId);
    }
    if (!spatialEdges) return;
    renderEdgesSvg({
      svg: spatialEdges,
      doc: document,
      rects: spatialRects,
      connections,
      storyActive: spatialStory.active,
      revealedIds: spatialStory.revealed,
      activeBoardId: activeId,
      newestEdgeId: spatialStory.newestEdgeId,
      dark: false,
      onSelectTarget(toId, edgeId) {
        if (spatialStory.active) revealSpatialStoryNode(toId, edgeId);
        else focusSpatialNode(toId, true);
      },
    });
  }

  function revealSpatialStoryNode(id: string, edgeId: string | null): void {
    spatialStory.revealed.add(id);
    spatialStory.newestEdgeId = edgeId;
    const exIdx = spatialStory.visited.indexOf(id);
    if (exIdx >= 0 && exIdx <= spatialStory.cursor) {
      spatialStory.cursor = exIdx;
    } else {
      spatialStory.visited = [...spatialStory.visited.slice(0, spatialStory.cursor + 1), id];
      spatialStory.cursor = spatialStory.visited.length - 1;
    }
    renderSpatialEdges();
    renderSpatialBar();
    focusSpatialNode(id, true);
  }

  function stepSpatialStory(delta: number): void {
    if (!spatialStory.active) return;
    if (delta < 0) {
      if (spatialStory.cursor <= 0) return;
      spatialStory.cursor -= 1;
      spatialStory.newestEdgeId = null;
      renderSpatialEdges();
      renderSpatialBar();
      const prevId = spatialStory.visited[spatialStory.cursor];
      if (prevId) focusSpatialNode(prevId, true);
      return;
    }
    if (spatialStory.cursor < spatialStory.visited.length - 1) {
      spatialStory.cursor += 1;
      spatialStory.newestEdgeId = null;
      renderSpatialEdges();
      renderSpatialBar();
      const nextVisited = spatialStory.visited[spatialStory.cursor];
      if (nextVisited) focusSpatialNode(nextVisited, true);
      return;
    }
    const curId = spatialStory.visited[spatialStory.cursor];
    const outgoing = connections.filter((c) => c.from === curId && !spatialStory.revealed.has(c.to));
    if (outgoing.length > 0) {
      revealSpatialStoryNode(outgoing[0]!.to, outgoing[0]!.id);
      return;
    }
    const nextId = spatialStory.seq.find((id) => !spatialStory.revealed.has(id));
    if (nextId) {
      const edge = connections.find((c) => c.to === nextId && spatialStory.revealed.has(c.from));
      revealSpatialStoryNode(nextId, edge?.id ?? null);
    } else {
      fitSpatial(true);
    }
  }

  function startSpatialStory(): void {
    spatialStory.seq = computeStoryOrder(
      boards.map((b) => b.id),
      connections,
      explicitStoryOrder,
    );
    const first = spatialStory.seq[0];
    if (!first) return;
    spatialStory.active = true;
    spatialStory.revealed = new Set([first]);
    spatialStory.visited = [first];
    spatialStory.cursor = 0;
    spatialStory.newestEdgeId = null;
    renderSpatialEdges();
    renderSpatialBar();
    focusSpatialNode(first, true);
  }

  function exitSpatialStory(): void {
    spatialStory.active = false;
    spatialStory.newestEdgeId = null;
    if (spatialStory.immersive) {
      spatialStory.immersive = false;
      document.body.removeAttribute("data-spatial-immersive");
      selectDeck(state.boardId, true);
      return;
    }
    renderSpatialEdges();
    renderSpatialBar();
    fitSpatial(true);
  }

  function renderSpatialBar(): void {
    if (!spatialBar) return;
    while (spatialBar.firstChild) spatialBar.removeChild(spatialBar.firstChild);
    const mkBtn = (text: string, cls: string, onClick: () => void, disabled = false): HTMLButtonElement => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = `demo-btn${cls ? ` ${cls}` : ""}`;
      b.textContent = text;
      b.disabled = disabled;
      b.addEventListener("click", onClick);
      return b;
    };
    const mkSep = (): HTMLSpanElement => {
      const s = document.createElement("span");
      s.className = "demo-sep";
      return s;
    };

    if (!spatialStory.active) {
      spatialBar.appendChild(mkBtn(label("spatialStoryStart"), "active", startSpatialStory));
      spatialBar.appendChild(mkBtn(label("spatialStoryFit"), "", () => fitSpatial(true)));
    } else {
      const curId = spatialStory.visited[spatialStory.cursor] ?? spatialStory.seq[0] ?? "";
      const curBoard = boards[boardIndex(curId)];
      const revCount = spatialStory.revealed.size;
      spatialBar.appendChild(
        mkBtn(`‹ ${label("spatialStoryPrev")}`, "", () => stepSpatialStory(-1), spatialStory.cursor <= 0),
      );
      const posSpan = document.createElement("span");
      posSpan.style.cssText =
        "font:600 12px/1 var(--t-font-sans);padding:0 6px;color:var(--t-text-primary);max-width:220px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;";
      posSpan.textContent = `${revCount}/${spatialStory.seq.length} · ${curBoard ? curBoard.title : curId}`;
      spatialBar.appendChild(posSpan);

      const outgoing = connections.filter((c) => c.from === curId);
      if (outgoing.length >= 2) {
        for (const edge of outgoing.slice(0, 3)) {
          const tb = boards[boardIndex(edge.to)];
          const lbl = edge.label || (tb ? tb.title : edge.to);
          spatialBar.appendChild(
            mkBtn(`${label("spatialBranchPrefix")}: ${lbl} ›`, "active", () => revealSpatialStoryNode(edge.to, edge.id)),
          );
        }
      } else {
        const hasMore = revCount < spatialStory.seq.length || spatialStory.cursor < spatialStory.visited.length - 1;
        spatialBar.appendChild(
          mkBtn(`${hasMore ? label("spatialStoryNext") : label("spatialStoryFit")} ›`, "active", () =>
            stepSpatialStory(1),
          ),
        );
      }
      spatialBar.appendChild(mkSep());
      spatialBar.appendChild(mkBtn(label("spatialStoryFit"), "", () => fitSpatial(true)));
      spatialBar.appendChild(mkBtn(label("spatialStoryReset"), "", startSpatialStory));
      spatialBar.appendChild(mkBtn(label("spatialStoryExit"), "", exitSpatialStory));
    }

    spatialBar.appendChild(mkSep());
    spatialBar.appendChild(mkBtn(label("inkLaser"), inkTool === "laser" ? "active" : "", () => toggleShareInk("laser")));
    spatialBar.appendChild(mkBtn(label("inkPen"), inkTool === "pen" ? "active" : "", () => toggleShareInk("pen")));
    if (inkTool === "pen") {
      for (const hex of INK_PALETTE) {
        const d = document.createElement("button");
        d.type = "button";
        d.className = `ink-dot${inkColor === hex ? " active" : ""}`;
        d.style.backgroundColor = hex;
        d.addEventListener("click", () => {
          inkColor = hex;
          inkController?.setColor(hex);
          renderSpatialBar();
        });
        spatialBar.appendChild(d);
      }
    }
    if (inkStrokeCount > 0) {
      spatialBar.appendChild(mkBtn(label("inkClear"), "", clearShareInk));
    }
  }

  function layoutSpatialNode(boardId: string): void {
    const node = spatialNodes.get(boardId);
    const rect = spatialRects.get(boardId);
    if (!node || !rect) return;
    const idx = boardIndex(boardId);
    if (idx < 0) return;
    const b = boards[idx]!;
    const baseH = b.height || (rect.width <= 520 ? 844 : 720);
    const measured = measuredHeights[boardId] || 0;
    const nextH = Math.min(24000, Math.max(baseH, measured));
    if (rect.height !== nextH) {
      rect.height = nextH;
      node.el.style.height = `${nextH}px`;
      renderSpatialEdges();
    }
  }

  function mountSpatialOnce(): void {
    if (spatialView.mounted || !spatialWorld || !spatialStage) return;
    spatialView.mounted = true;
    let cursorX = 0;
    for (const b of boards) {
      const bw = b.width || 1100;
      const baseH = b.height || (bw <= 520 ? 844 : 720);
      const bh = Math.min(24000, Math.max(baseH, measuredHeights[b.id] || 0));
      const bx = typeof b.x === "number" ? b.x : cursorX;
      const by = typeof b.y === "number" ? b.y : 64;
      cursorX = Math.max(cursorX, bx + bw + 180);
      spatialRects.set(b.id, { x: bx, y: by, width: bw, height: bh });

      const wrap = document.createElement("div");
      wrap.className = "spatial-node";
      wrap.style.left = `${bx}px`;
      wrap.style.top = `${by}px`;
      wrap.style.width = `${bw}px`;
      wrap.style.height = `${bh}px`;

      const lbl = document.createElement("div");
      lbl.className = "spatial-node-label";
      lbl.textContent = b.title;
      lbl.addEventListener("click", (ev) => {
        ev.stopPropagation();
        focusSpatialNode(b.id, true);
      });
      wrap.appendChild(lbl);

      if (b.isImage) {
        const img = document.createElement("img");
        img.className = "spatial-node-img";
        img.alt = b.title;
        img.src = b.src;
        img.setAttribute("data-board-id", b.id);
        img.addEventListener("load", () => {
          if (!b.height && img.naturalWidth > 0 && img.naturalHeight > 0) {
            const nextH = Math.min(24000, Math.max(120, Math.round(bw * (img.naturalHeight / img.naturalWidth))));
            measuredHeights[b.id] = nextH;
            const r = spatialRects.get(b.id);
            if (r && r.height !== nextH) {
              r.height = nextH;
              wrap.style.height = `${nextH}px`;
              renderSpatialEdges();
            }
          }
        });
        wrap.appendChild(img);
        spatialWorld.appendChild(wrap);
        spatialNodes.set(b.id, { el: wrap, label: lbl, iframe: null, image: img });
      } else {
        const ifr = document.createElement("iframe");
        ifr.setAttribute("sandbox", "allow-scripts");
        ifr.setAttribute("data-board-id", b.id);
        ifr.title = b.title;
        ifr.src = b.src;
        ifr.addEventListener("load", () => {
          bindFrameKeys(ifr);
          requestFrameSize(ifr);
        });
        wrap.appendChild(ifr);
        spatialWorld.appendChild(wrap);
        spatialNodes.set(b.id, { el: wrap, label: lbl, iframe: ifr, image: null });
      }
    }

    spatialStage.addEventListener(
      "wheel",
      (ev) => {
        ev.preventDefault();
        const rect = spatialStage.getBoundingClientRect();
        const px = ev.clientX - rect.left;
        const py = ev.clientY - rect.top;
        if (ev.ctrlKey || ev.metaKey || (Math.abs(ev.deltaY) > 0 && Math.abs(ev.deltaX) === 0)) {
          const factor = Math.exp(-Math.max(-60, Math.min(60, ev.deltaY)) * 0.008);
          const nextZ = Math.max(0.08, Math.min(3, spatialView.zoom * factor));
          const wx = (px - spatialView.x) / spatialView.zoom;
          const wy = (py - spatialView.y) / spatialView.zoom;
          spatialView.zoom = nextZ;
          spatialView.x = px - wx * nextZ;
          spatialView.y = py - wy * nextZ;
        } else {
          spatialView.x -= ev.deltaX;
          spatialView.y -= ev.deltaY;
        }
        applySpatialTransform();
      },
      { passive: false },
    );

    spatialStage.addEventListener("pointerdown", (ev) => {
      if (ev.button !== 0 && ev.button !== 1) return;
      const target = ev.target instanceof Element ? ev.target : null;
      if (target?.closest(".spatial-node-label, .spatial-edge, .dc-edge")) return;
      spatialView.drag = { x: ev.clientX, y: ev.clientY, vx: spatialView.x, vy: spatialView.y, id: ev.pointerId };
      spatialStage.classList.add("is-dragging");
      spatialWorld.classList.add("is-dragging");
      try {
        spatialStage.setPointerCapture?.(ev.pointerId);
      } catch {
        // Ignore capture failure.
      }
    });

    spatialStage.addEventListener("pointermove", (ev) => {
      if (!spatialView.drag || ev.pointerId !== spatialView.drag.id) return;
      spatialView.x = spatialView.drag.vx + ev.clientX - spatialView.drag.x;
      spatialView.y = spatialView.drag.vy + ev.clientY - spatialView.drag.y;
      applySpatialTransform();
    });

    const endSpatialDrag = (ev: PointerEvent) => {
      if (!spatialView.drag || ev.pointerId !== spatialView.drag.id) return;
      spatialView.drag = null;
      spatialStage.classList.remove("is-dragging");
      spatialWorld.classList.remove("is-dragging");
    };
    spatialStage.addEventListener("pointerup", endSpatialDrag);
    spatialStage.addEventListener("pointercancel", endSpatialDrag);
  }

  function selectSpatial(immersive: boolean, pushHash: boolean): void {
    if (!boards.length) return;
    mountSpatialOnce();
    spatialStory.immersive = immersive;
    if (spatialStory.immersive) document.body.setAttribute("data-spatial-immersive", "true");
    else document.body.removeAttribute("data-spatial-immersive");
    showView("spatial");
    if (pushHash) setHash("#spatial");
    if (immersive || connections.length) {
      startSpatialStory();
    } else {
      spatialStory.active = false;
      renderSpatialEdges();
      renderSpatialBar();
      fitSpatial(false);
    }
  }

  function handleSpatialNavBoard(matchedId: string): void {
    if (spatialStory.active) {
      const edge = connections.find((c) => c.to === matchedId && spatialStory.revealed.has(c.from));
      revealSpatialStoryNode(matchedId, edge?.id ?? null);
    } else {
      state.boardId = matchedId;
      markActive();
      focusSpatialNode(matchedId, true);
    }
  }

  function handleNavBoardInMode(matchedId: string): void {
    if (state.view === "demo") {
      loadDemoBoard(matchedId, true);
      setHash(`#demo=${encodeURIComponent(matchedId)}`);
    } else if (state.view === "deck") {
      scrollDeckToBoard(matchedId, true, false);
      setHash(`#deck=${encodeURIComponent(matchedId)}`);
    } else {
      selectBoard(matchedId, true);
    }
  }

  function handleMeasuredHeight(boardId: string, height: number): boolean {
    const next = Math.min(24000, Math.max(120, Math.ceil(height)));
    if (measuredHeights[boardId] === next) return false;
    measuredHeights[boardId] = next;
    if (state.view === "board" && state.boardId === boardId) layoutBoard();
    if (state.view === "deck") {
      const idx = boardIndex(boardId);
      if (idx >= 0) layoutDeckCard(boards[idx]!);
      if (pendingDeckAnchor && Date.now() < pendingDeckAnchorUntil) {
        const anchorCard = findByAttr("data-deck-board", pendingDeckAnchor);
        if (anchorCard && typeof anchorCard.scrollIntoView === "function") {
          suppressSpyUntil = Date.now() + 450;
          anchorCard.scrollIntoView({ behavior: "auto", block: "start" });
        }
      }
    }
    return spatialView.mounted;
  }

  // ---- In-Page Language Switching (zh-CN <-> en) ------------------------------------------------
  function applyLangDom(): void {
    document.documentElement.lang = currentLang;
    const dict = getLabels();
    const kindDict = data.reportKindLabels?.[currentLang] ?? {};

    const textEls = document.querySelectorAll<HTMLElement>("[data-i18n]");
    for (let i = 0; i < textEls.length; i += 1) {
      const el = textEls[i]!;
      const key = el.getAttribute("data-i18n");
      if (!key) continue;
      const prefix = el.getAttribute("data-i18n-prefix") ?? "";
      const suffix = el.getAttribute("data-i18n-suffix") ?? "";
      const translated = dict[key];
      if (translated !== undefined) el.textContent = `${prefix}${translated}${suffix}`;
    }

    const titleEls = document.querySelectorAll<HTMLElement>("[data-i18n-title]");
    for (let i = 0; i < titleEls.length; i += 1) {
      const el = titleEls[i]!;
      const key = el.getAttribute("data-i18n-title");
      if (!key) continue;
      const suffix = el.getAttribute("data-i18n-title-suffix") ?? "";
      const translated = dict[key];
      if (translated !== undefined) el.setAttribute("title", `${translated}${suffix}`);
    }

    const ariaEls = document.querySelectorAll<HTMLElement>("[data-i18n-aria]");
    for (let i = 0; i < ariaEls.length; i += 1) {
      const el = ariaEls[i]!;
      const key = el.getAttribute("data-i18n-aria");
      if (!key) continue;
      const translated = dict[key];
      if (translated !== undefined) el.setAttribute("aria-label", translated);
    }

    const kindEls = document.querySelectorAll<HTMLElement>("[data-report-kind]");
    for (let i = 0; i < kindEls.length; i += 1) {
      const el = kindEls[i]!;
      const kind = el.getAttribute("data-report-kind") ?? "";
      if (kindDict[kind]) el.textContent = kindDict[kind]!;
    }

    const statusEls = document.querySelectorAll<HTMLElement>("[data-status-badge]");
    const st = data.statusState ?? "";
    const ver = data.statusVersion ?? "";
    const statusKey =
      st === "delivered"
        ? "delivered"
        : st === "implementing"
          ? "implementing"
          : st === "approved"
            ? "approved"
            : st === "in_review"
              ? "pending"
              : st === "revising"
                ? "revising"
                : "draft";
    const baseStatus = dict[statusKey] ?? data.statusLabel;
    const fullStatus =
      (st === "delivered" || st === "implementing" || st === "approved") && ver
        ? `${baseStatus} ${ver}`
        : baseStatus;
    for (let i = 0; i < statusEls.length; i += 1) {
      statusEls[i]!.textContent = fullStatus;
    }

    if (langToggleBtn) {
      langToggleBtn.textContent = dict.langSwitch ?? (currentLang === "en" ? "ZH" : "EN");
      const switchTitle = dict.langSwitchTitle ?? "";
      if (switchTitle) {
        langToggleBtn.title = switchTitle;
        langToggleBtn.setAttribute("aria-label", switchTitle);
      }
    }

    syncEmbedCrumb();
    updateMobileBar();
    postKeywayNav();
    if (state.view === "spatial") renderSpatialBar();
    if (state.view === "report" && state.reportId) {
      const activeReport = reports.find((r) => r.id === state.reportId);
      if (activeReport && activeReport.format === "compare") {
        renderReport(activeReport);
      }
    }
  }

  function setLang(next: ShareLang, persist = true): void {
    currentLang = next === "en" ? "en" : "zh-CN";
    applyLangDom();
    if (!persist) return;
    try {
      window.localStorage?.setItem(LANG_STORAGE_KEY, currentLang);
    } catch {
      // Ignore storage failures.
    }
    if (/^https?:$/.test(location.protocol)) {
      try {
        const url = new URL(location.href);
        url.searchParams.set("lang", currentLang);
        history.replaceState(null, "", url.pathname + url.search + url.hash);
      } catch {
        // Ignore history restriction.
      }
    }
  }

  // Detect URL `?lang=` or saved language preference on startup.
  const normalizeShareLang = (raw: string | null | undefined): ShareLang | null => {
    const cleaned = String(raw ?? "").trim().toLowerCase();
    if (!cleaned) return null;
    if (cleaned === "en" || cleaned.startsWith("en-")) return "en";
    if (cleaned === "zh" || cleaned.startsWith("zh-")) return "zh-CN";
    return null;
  };
  try {
    const queryLang = normalizeShareLang(new URLSearchParams(location.search).get("lang"));
    if (queryLang) {
      if (queryLang !== currentLang) setLang(queryLang, false);
    } else {
      const savedLang = normalizeShareLang(window.localStorage?.getItem(LANG_STORAGE_KEY));
      if (savedLang && savedLang !== currentLang) {
        setLang(savedLang, false);
      }
    }
  } catch {
    // Ignore URL/storage errors.
  }

  langToggleBtn?.addEventListener("click", () => {
    setLang(currentLang === "en" ? "zh-CN" : "en", true);
  });

  // ---- DOM Event Wiring -------------------------------------------------------------------------
  document.addEventListener("click", (event) => {
    const raw = event.target instanceof Element ? event.target : null;
    if (!raw) return;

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

    const target = raw.closest<HTMLElement>("[data-goto], [data-zoom], [data-single-board], [data-copy-board]");
    if (!target) return;

    const copyBoard = target.getAttribute("data-copy-board");
    if (copyBoard) {
      const shareUrl = `${location.origin}${location.pathname}#deck=${encodeURIComponent(copyBoard)}`;
      const showCopied = () => {
        const oldHtml = target.innerHTML;
        target.innerHTML = CHECK_SVG;
        target.classList.add("copied");
        window.setTimeout(() => {
          target.innerHTML = oldHtml;
          target.classList.remove("copied");
        }, 1300);
      };
      void copyTextToClipboard(shareUrl).then((ok) => {
        if (ok) {
          showCopied();
        } else {
          const prevTitle = target.getAttribute("title") ?? "";
          target.setAttribute("title", label("copyFailed", "Copy failed"));
          window.setTimeout(() => target.setAttribute("title", prevTitle), 1800);
        }
      });
      return;
    }

    const singleBoard = target.getAttribute("data-single-board");
    if (singleBoard) {
      selectBoard(singleBoard, true);
      return;
    }

    const zoom = target.getAttribute("data-zoom");
    if (zoom === "fit" || zoom === "actual") {
      setZoom(zoom);
      return;
    }

    const kind = target.getAttribute("data-goto");
    const id = target.getAttribute("data-id") ?? "";
    const fromComments = Boolean(commentsDrawer && commentsDrawer.contains(target));
    if (kind === "overview") selectOverview(true);
    else if (kind === "deck") selectDeck(null, true);
    else if (kind === "single") selectBoard(state.boardId ?? boards[0]?.id ?? "", true);
    else if (kind === "spatial") selectSpatial(false, true);
    else if (kind === "board") {
      if (state.view === "deck") {
        scrollDeckToBoard(id, true);
        setHash(`#deck=${encodeURIComponent(id)}`);
        if (mobileDrawer) mobileDrawer.hidden = true;
      } else {
        selectBoard(id, true);
      }
      if (fromComments && commentsDrawer && window.innerWidth < 900) {
        commentsDrawer.hidden = true;
        commentsToggle?.classList.remove("active");
      }
    } else if (kind === "report") {
      selectReport(id, true);
    }
  });

  prevBtn?.addEventListener("click", () => step(-1));
  nextBtn?.addEventListener("click", () => step(1));
  mPrev?.addEventListener("click", () => step(-1));
  mNext?.addEventListener("click", () => step(1));
  mDir?.addEventListener("click", () => {
    if (mobileDrawer) mobileDrawer.hidden = !mobileDrawer.hidden;
  });
  getEl<HTMLElement>("mobile-drawer-close")?.addEventListener("click", () => {
    if (mobileDrawer) mobileDrawer.hidden = true;
  });
  getEl<HTMLElement>("nav-toggle")?.addEventListener("click", toggleSidebar);
  if (commentsToggle && commentsDrawer) {
    commentsToggle.addEventListener("click", toggleComments);
  }
  getEl<HTMLElement>("comments-close")?.addEventListener("click", () => {
    if (!commentsDrawer) return;
    commentsDrawer.hidden = true;
    commentsToggle?.classList.remove("active");
  });

  modeDemoBtn?.addEventListener("click", () => selectDemo(state.boardId, true));
  demoBackBtn?.addEventListener("click", () => {
    if (demoCursor > 0) {
      demoCursor -= 1;
      loadDemoBoard(demoHistory[demoCursor]!, false);
    }
  });
  demoFwdBtn?.addEventListener("click", () => {
    if (demoCursor < demoHistory.length - 1) {
      demoCursor += 1;
      loadDemoBoard(demoHistory[demoCursor]!, false);
    }
  });
  demoPicker?.addEventListener("change", () => loadDemoBoard(demoPicker.value, true));
  demoVpDesk?.addEventListener("click", () => {
    demoViewport = "desktop";
    syncDemoControls();
  });
  demoVpMob?.addEventListener("click", () => {
    demoViewport = "mobile";
    syncDemoControls();
  });

  const demoSpeedBtns = document.querySelectorAll<HTMLElement>("[data-demo-speed]");
  for (let i = 0; i < demoSpeedBtns.length; i += 1) {
    const btn = demoSpeedBtns[i]!;
    btn.addEventListener("click", () => {
      demoMotion.reduced = false;
      demoMotion.speed = Number(btn.getAttribute("data-demo-speed")) || 1;
      syncDemoControls();
      postDemoMotion(false);
    });
  }
  demoReplayBtn?.addEventListener("click", () => postDemoMotion(true));
  demoReducedBtn?.addEventListener("click", () => {
    demoMotion.reduced = !demoMotion.reduced;
    syncDemoControls();
    postDemoMotion(false);
  });
  demoResetBtn?.addEventListener("click", () => {
    demoState = {};
    persistDemoState();
    const targetId = state.boardId ?? defaultDemoBoardId();
    if (demoFrame) demoFrame.src = "about:blank";
    window.setTimeout(() => {
      if (targetId) loadDemoBoard(targetId, false);
    }, 10);
  });
  demoCollapseBtn?.addEventListener("click", () => {
    if (demoCapsule) demoCapsule.hidden = true;
    if (demoExpand) demoExpand.hidden = false;
  });
  demoExpand?.addEventListener("click", () => {
    if (demoCapsule) demoCapsule.hidden = false;
    if (demoExpand) demoExpand.hidden = true;
  });
  demoExitBtn?.addEventListener("click", () => selectDeck(state.boardId, true));
  demoCopyBtn?.addEventListener("click", () => {
    let demoHref = location.href.replace(/index\.html(?:[?#].*)?$/, "demo.html").replace(/[?#].*$/, "");
    if (!/demo\.html$/.test(demoHref)) demoHref = demoHref.replace(/\/?$/, "/demo.html");
    void copyTextToClipboard(demoHref).then((ok) => {
      demoCopyBtn.textContent = ok ? label("demoCopied", "Copied") : label("copyFailed", "Copy failed");
      window.setTimeout(() => {
        demoCopyBtn.textContent = label("demoCopy", "Copy demo link");
      }, 1800);
    });
  });

  demoFrame?.addEventListener("load", () => {
    bindFrameKeys(demoFrame);
    postDemoMotion(false);
    try {
      demoFrame.contentWindow?.postMessage({ mark: SHARE_MARK, type: "dc-state-sync", state: demoState }, "*");
    } catch {
      // Ignore detached frame.
    }
  });

  if (frame) {
    frame.addEventListener("load", () => {
      bindFrameKeys(frame);
      requestFrameSize(frame);
    });
    requestFrameSize(frame);
  }

  const deckFrames = document.querySelectorAll<HTMLIFrameElement>("iframe.deck-frame");
  for (let i = 0; i < deckFrames.length; i += 1) {
    const df = deckFrames[i]!;
    df.addEventListener("load", () => {
      bindFrameKeys(df);
      requestFrameSize(df);
    });
  }

  if (deckTopBtn && deckView) {
    deckTopBtn.addEventListener("click", () => {
      deckView.scrollTo({ top: 0, behavior: "smooth" });
    });
  }

  if (deckView) {
    const clearAnchor = () => {
      pendingDeckAnchor = null;
    };
    deckView.addEventListener("wheel", clearAnchor, { passive: true });
    deckView.addEventListener("touchstart", clearAnchor, { passive: true });
    deckView.addEventListener("pointerdown", clearAnchor, { passive: true });
    let spyRaf = 0;
    deckView.addEventListener(
      "scroll",
      () => {
        if (deckTopBtn) {
          const shouldHide = deckView.scrollTop < 480;
          if (deckTopBtn.hidden !== shouldHide) deckTopBtn.hidden = shouldHide;
        }
        if (spyRaf || state.view !== "deck" || Date.now() < suppressSpyUntil) return;
        spyRaf = requestAnimationFrame(() => {
          spyRaf = 0;
          const topLine = deckView.getBoundingClientRect().top + 96;
          let current = boards[0]?.id ?? null;
          for (const board of boards) {
            const el = findByAttr("data-deck-board", board.id);
            if (!el) continue;
            if (el.getBoundingClientRect().top <= topLine) current = board.id;
            else break;
          }
          if (current && current !== state.boardId) {
            state.boardId = current;
            markActive();
            updateMobileBar();
          }
        });
      },
      { passive: true },
    );
  }

  window.addEventListener("resize", () => {
    layoutBoard();
    layoutDeck();
  });

  function routeFromHash(): boolean {
    const hash = (location.hash || "").replace(/^#/, "");
    if (hash === "spatial") {
      selectSpatial(false, false);
      return true;
    }
    if (hash === "demo") {
      if (connections.length) selectSpatial(true, false);
      else selectDemo(null, false);
      return true;
    }
    if (hash.startsWith("demo=")) {
      const demoBoard = decodeURIComponent(hash.slice(5));
      if (boardIndex(demoBoard) >= 0) {
        selectDemo(demoBoard, false);
        return true;
      }
    }
    if (hash === "overview") {
      selectOverview(false);
      return true;
    }
    if (hash === "deck") {
      selectDeck(null, false);
      return true;
    }
    if (hash.startsWith("deck=")) {
      const deckBoard = decodeURIComponent(hash.slice(5));
      if (boardIndex(deckBoard) >= 0) {
        selectDeck(deckBoard, false);
        return true;
      }
    }
    if (hash.startsWith("board=")) {
      const board = decodeURIComponent(hash.slice(6));
      if (boardIndex(board) >= 0) {
        selectBoard(board, false);
        return true;
      }
    }
    if (hash.startsWith("report=")) {
      const reportId = decodeURIComponent(hash.slice(7));
      if (reports.some((r) => r.id === reportId)) {
        selectReport(reportId, false);
        return true;
      }
    }
    return false;
  }

  window.addEventListener("hashchange", () => {
    routeFromHash();
  });

  function bootInitialRoute(): void {
    let initialModeParam = "";
    try {
      initialModeParam = new URLSearchParams(location.search).get("mode") ?? "";
    } catch {
      initialModeParam = "";
    }
    if (!routeFromHash()) {
      if (initialModeParam === "spatial" && boards.length >= 1) {
        selectSpatial(false, false);
      } else if (initialModeParam === "demo" && boards.length >= 1) {
        if (connections.length) selectSpatial(true, false);
        else selectDemo(null, false);
      } else if (boards.length >= 1) {
        selectDeck(null, false);
      } else {
        selectOverview(false);
      }
    }
    zoomFit?.classList.toggle("active", state.zoom === "fit");
    zoomActual?.classList.toggle("active", state.zoom === "actual");
  }

  return {
    state,
    getLang: () => currentLang,
    setLang: (next) => setLang(next, true),
    isInkActive: () => inkTool !== "off",
    hasInkStrokes: () => inkStrokeCount > 0,
    setShareInk,
    toggleShareInk,
    clearShareInk,
    isSpatialStoryActive: () => spatialStory.active,
    startSpatialStory,
    exitSpatialStory,
    stepSpatialStory,
    fitSpatial,
    selectOverview,
    selectDeck,
    selectBoard,
    selectDemo,
    selectSpatial,
    layoutSpatialNode,
    resolveBoardTarget,
    handleSpatialNavBoard,
    handleNavBoardInMode,
    handleMeasuredHeight,
    handleDemoStateUpdate(nextState) {
      demoState = nextState;
      persistDemoState();
    },
    toggleSidebar,
    toggleComments,
    setZoom,
    step,
    hasBoards: () => boards.length > 0,
    firstBoardId: () => boards[0]?.id ?? null,
    hasCommentsDrawer: () => Boolean(commentsDrawer),
    closeOverlays() {
      let closed = false;
      if (commentsDrawer && !commentsDrawer.hidden) {
        commentsDrawer.hidden = true;
        commentsToggle?.classList.remove("active");
        closed = true;
      }
      if (mobileDrawer && !mobileDrawer.hidden) {
        mobileDrawer.hidden = true;
        closed = true;
      }
      return closed;
    },
    getDemoFrame: () => demoFrame,
    getStageFrame: () => frame,
    bindKeyHandler(handler) {
      keyHandler = handler;
      document.addEventListener("keydown", handler);
      bindFrameKeys(frame);
    },
    bootInitialRoute,
  };
}

if (typeof window !== "undefined") {
  window.__DC_SHARE_BOOT__ = mountShareRuntime;
}
