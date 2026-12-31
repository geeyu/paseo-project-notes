import type { ArtboardConnection } from "../../../shared/canvas/design";
import { deriveShareStatus } from "../../../shared/canvas/workflow-presenter";
import type { PresentationInkTool } from "../presentation-ink";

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
  /** Optional server-prerendered, XSS-sanitized HTML for markdown reports. */
  contentHtml?: string;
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
  openLightbox(boardId?: string | null): void;
  closeLightbox(): void;
  isLightboxOpen(): boolean;
  openPalette(): void;
  openShortcuts(): void;
  toggleTheme(): void;
  handleOverlayKey(ev: KeyboardEvent): boolean;
  getLightboxFrame(): HTMLIFrameElement | null;
  getDemoFrame(): HTMLIFrameElement | null;
  getStageFrame(): HTMLIFrameElement | null;
  bindKeyHandler(handler: (ev: KeyboardEvent) => void): void;
  bootInitialRoute(): void;
}

export const SHARE_MARK = "design-share/1";
export const LANG_STORAGE_KEY = "dc-share-lang";
export const CHECK_SVG =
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

export function getEl<T extends HTMLElement>(id: string): T | null {
  return document.getElementById(id) as T | null;
}

export function findByAttr(attr: string, value: string): HTMLElement | null {
  const list = document.querySelectorAll<HTMLElement>(`[${attr}]`);
  for (let i = 0; i < list.length; i += 1) {
    if (list[i]!.getAttribute(attr) === value) return list[i]!;
  }
  return null;
}

export function requestFrameSize(targetFrame: HTMLIFrameElement | null): void {
  try {
    targetFrame?.contentWindow?.postMessage({ mark: SHARE_MARK, type: "ping" }, "*");
  } catch {
    // Ignore detached frame.
  }
}

export function boardIndexOf(boards: readonly ShareBoardMeta[], id: string | null): number {
  if (!id) return -1;
  for (let i = 0; i < boards.length; i += 1) {
    if (boards[i]!.id === id) return i;
  }
  return -1;
}

export function resolveBoardTargetOf(boards: readonly ShareBoardMeta[], target: string): string | null {
  if (!target) return null;
  if (boardIndexOf(boards, target) >= 0) return target;
  const clean = String(target).replace(/^\.\//, "").split(/[?#]/)[0] ?? "";
  for (const board of boards) {
    const file = board.file || "";
    if (file === clean || file.split("/").pop() === clean) return board.id;
  }
  return null;
}

export function normalizeShareLang(raw: string | null | undefined): ShareLang | null {
  const cleaned = String(raw ?? "").trim().toLowerCase();
  if (!cleaned) return null;
  if (cleaned === "en" || cleaned.startsWith("en-")) return "en";
  if (cleaned === "zh" || cleaned.startsWith("zh-")) return "zh-CN";
  return null;
}

export interface ShareRouterDeps {
  data: SharePayload;
  boards: readonly ShareBoardMeta[];
  reports: readonly ShareReportMeta[];
  connections: readonly ArtboardConnection[];
  state: ShareState;
  onBeforeShowView(view: ShareViewKind): void;
  onSelectOverview(pushHash: boolean): void;
  onSelectDeck(boardId: string | null, pushHash: boolean): void;
  onSelectBoard(id: string, pushHash: boolean): void;
  onSelectDemo(id: string | null, pushHash: boolean): void;
  onSelectSpatial(immersive: boolean, pushHash: boolean): void;
  onSelectReport(id: string, pushHash: boolean): void;
  onLangApplied(): void;
}

export interface ShareRouterController {
  getLang(): ShareLang;
  getLabels(): Record<string, string>;
  label(key: string, fallback?: string): string;
  setLang(next: ShareLang, persist?: boolean): void;
  initSavedLang(): void;
  setHash(hash: string): void;
  markActive(): void;
  syncEmbedCrumb(): void;
  updateMobileBar(): void;
  showView(view: ShareViewKind): void;
  routeFromHash(): boolean;
  bootInitialRoute(): void;
}

export function createShareRouter(deps: ShareRouterDeps): ShareRouterController {
  const { data, boards, reports, connections, state } = deps;

  let isEmbedded = false;
  try {
    isEmbedded = window.self !== window.top;
  } catch {
    isEmbedded = true;
  }
  if (isEmbedded) document.documentElement.classList.add("kw-embed");

  let currentLang: ShareLang =
    data.lang === "en" || document.documentElement.lang === "en" ? "en" : "zh-CN";

  const hubBack = getEl<HTMLAnchorElement>("hub-back");
  const embedSeq = getEl<HTMLElement>("embed-seq");
  const embedLabel = getEl<HTMLElement>("embed-label");
  const modeOverviewBtn = getEl<HTMLButtonElement>("mode-overview");
  const modeDeckBtn = getEl<HTMLButtonElement>("mode-deck");
  const modeSingleBtn = getEl<HTMLButtonElement>("mode-single");
  const modeDemoBtn = getEl<HTMLButtonElement>("mode-demo");
  const modeSpatialBtn = getEl<HTMLButtonElement>("mode-spatial");
  const langToggleBtn = getEl<HTMLButtonElement>("lang-toggle");
  const zoomControls = getEl<HTMLElement>("zoom-controls");
  const zoomFit = getEl<HTMLButtonElement>("zoom-fit");
  const zoomActual = getEl<HTMLButtonElement>("zoom-actual");
  const mPrev = getEl<HTMLButtonElement>("m-prev");
  const mNext = getEl<HTMLButtonElement>("m-next");
  const mDir = getEl<HTMLButtonElement>("m-dir");

  const getLabels = (): Record<string, string> =>
    data.labels?.[currentLang] ?? data.labels?.["zh-CN"] ?? {};

  const label = (key: string, fallback = ""): string => getLabels()[key] ?? fallback;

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
    const idx = boardIndexOf(boards, state.boardId);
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
    const idx = boardIndexOf(boards, state.boardId);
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
    deps.onBeforeShowView(view);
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

    const phEls = document.querySelectorAll<HTMLInputElement>("[data-i18n-placeholder]");
    for (let i = 0; i < phEls.length; i += 1) {
      const el = phEls[i]!;
      const key = el.getAttribute("data-i18n-placeholder");
      if (!key) continue;
      const translated = dict[key];
      if (translated !== undefined) el.placeholder = translated;
    }

    const kindEls = document.querySelectorAll<HTMLElement>("[data-report-kind]");
    for (let i = 0; i < kindEls.length; i += 1) {
      const el = kindEls[i]!;
      const kind = el.getAttribute("data-report-kind") ?? "";
      if (kindDict[kind]) el.textContent = kindDict[kind]!;
    }

    const statusEls = document.querySelectorAll<HTMLElement>("[data-status-badge]");
    const statusPresentation = deriveShareStatus(
      data.statusState,
      data.statusVersion,
      dict,
      data.statusLabel,
    );
    for (let i = 0; i < statusEls.length; i += 1) {
      const el = statusEls[i]!;
      el.textContent = statusPresentation.label;
      if (el.classList) {
        el.classList.remove("success", "warning", "info", "neutral");
        el.classList.add("badge", statusPresentation.tone);
      } else {
        el.className = `badge ${statusPresentation.tone}`;
      }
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
    deps.onLangApplied();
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

  function initSavedLang(): void {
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
  }

  langToggleBtn?.addEventListener("click", () => {
    setLang(currentLang === "en" ? "zh-CN" : "en", true);
  });

  function routeFromHash(): boolean {
    const hash = (location.hash || "").replace(/^#/, "");
    if (hash === "spatial") {
      deps.onSelectSpatial(false, false);
      return true;
    }
    if (hash === "demo") {
      if (connections.length) deps.onSelectSpatial(true, false);
      else deps.onSelectDemo(null, false);
      return true;
    }
    if (hash.startsWith("demo=")) {
      const demoBoard = decodeURIComponent(hash.slice(5));
      if (boardIndexOf(boards, demoBoard) >= 0) {
        deps.onSelectDemo(demoBoard, false);
        return true;
      }
    }
    if (hash === "overview") {
      deps.onSelectOverview(false);
      return true;
    }
    if (hash === "deck") {
      deps.onSelectDeck(null, false);
      return true;
    }
    if (hash.startsWith("deck=")) {
      const deckBoard = decodeURIComponent(hash.slice(5));
      if (boardIndexOf(boards, deckBoard) >= 0) {
        deps.onSelectDeck(deckBoard, false);
        return true;
      }
    }
    if (hash.startsWith("board=")) {
      const board = decodeURIComponent(hash.slice(6));
      if (boardIndexOf(boards, board) >= 0) {
        deps.onSelectBoard(board, false);
        return true;
      }
    }
    if (hash.startsWith("report=")) {
      const reportId = decodeURIComponent(hash.slice(7));
      if (reports.some((r) => r.id === reportId)) {
        deps.onSelectReport(reportId, false);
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
        deps.onSelectSpatial(false, false);
      } else if (initialModeParam === "demo" && boards.length >= 1) {
        if (connections.length) deps.onSelectSpatial(true, false);
        else deps.onSelectDemo(null, false);
      } else if (boards.length >= 1) {
        deps.onSelectDeck(null, false);
      } else {
        deps.onSelectOverview(false);
      }
    }
    zoomFit?.classList.toggle("active", state.zoom === "fit");
    zoomActual?.classList.toggle("active", state.zoom === "actual");
  }

  return {
    getLang: () => currentLang,
    getLabels,
    label,
    setLang,
    initSavedLang,
    setHash,
    markActive,
    syncEmbedCrumb,
    updateMobileBar,
    showView,
    routeFromHash,
    bootInitialRoute,
  };
}
