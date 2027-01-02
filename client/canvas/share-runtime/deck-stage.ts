import { deriveShareCompareVerdict } from "../../../shared/canvas/workflow-presenter";
import { createShareLiveReview } from "./live-review";
import { escapeShareHtml, renderMarkdownToHtml } from "./markdown";
import {
  boardIndexOf,
  findByAttr,
  getEl,
  requestFrameSize,
  type ShareBoardMeta,
  type SharePayload,
  type ShareReportMeta,
  type ShareState,
  type ShareZoomMode,
} from "./router";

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

export interface ShareDeckStageDeps {
  data: SharePayload;
  boards: readonly ShareBoardMeta[];
  reports: readonly ShareReportMeta[];
  state: ShareState;
  measuredHeights: Record<string, number>;
  label(key: string, fallback?: string): string;
  showView(view: "overview" | "deck" | "board" | "report"): void;
  setHash(hash: string): void;
  markActive(): void;
  updateMobileBar(): void;
  bindFrameKeys(frame: HTMLIFrameElement | null): void;
  openLightbox(boardId: string | null): void;
}

export interface ShareDeckStageController {
  layoutDeckCard(board: ShareBoardMeta): void;
  layoutDeck(): void;
  toggleCardZoom(boardId: string): void;
  scrollDeckToBoard(id: string, smooth: boolean, keepAnchored?: boolean): void;
  selectDeck(boardId: string | null, pushHash: boolean): void;
  layoutBoard(): void;
  setZoom(zoom: ShareZoomMode): void;
  stepSingleZoom(delta: number): void;
  selectBoard(id: string, pushHash: boolean): void;
  step(delta: number): void;
  selectOverview(pushHash: boolean): void;
  selectReport(id: string, pushHash: boolean): void;
  rerenderActiveCompareReport(): void;
  syncLang(): void;
  toggleSidebar(): void;
  toggleComments(): void;
  applyCommentFilter(next: "all" | "pending" | "resolved"): void;
  hasCommentsDrawer(): boolean;
  containsCommentTarget(el: Element): boolean;
  hideDrawersOnNav(fromComments: boolean): void;
  closeDrawers(): boolean;
  onMeasuredHeight(boardId: string): void;
  getStageFrame(): HTMLIFrameElement | null;
}

export function createShareDeckStage(deps: ShareDeckStageDeps): ShareDeckStageController {
  const { data, boards, reports, state, measuredHeights, label } = deps;

  const frame = getEl<HTMLIFrameElement>("stage-frame");
  const stageImage = getEl<HTMLImageElement>("stage-image");
  const frameScale = getEl<HTMLElement>("frame-scale");
  const stageWrap = getEl<HTMLElement>("stage-wrap");
  const canvasScroll = getEl<HTMLElement>("canvas-scroll");
  const deckView = getEl<HTMLElement>("view-deck");
  const deckTopBtn = getEl<HTMLButtonElement>("deck-top-btn");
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
  const mZoomOutBtn = getEl<HTMLButtonElement>("m-zoom-out");
  const mZoomResetBtn = getEl<HTMLButtonElement>("m-zoom-reset");
  const mZoomInBtn = getEl<HTMLButtonElement>("m-zoom-in");
  const mBoardLightboxBtn = getEl<HTMLButtonElement>("m-board-lightbox");
  const boardLightboxBtn = getEl<HTMLButtonElement>("board-lightbox-btn");

  const cardActualZoom = new Set<string>();
  let singleZoomCustom: number | null = null;
  let commentFilter: "all" | "pending" | "resolved" = "all";
  let suppressSpyUntil = 0;
  let pendingDeckAnchor: string | null = null;
  let pendingDeckAnchorUntil = 0;

  const liveReview = createShareLiveReview({
    boards,
    label,
    reapplyCommentFilter: () => applyCommentFilter(commentFilter),
  });

  function currentBoard(): ShareBoardMeta | null {
    const idx = boardIndexOf(boards, state.boardId);
    return idx >= 0 ? boards[idx]! : null;
  }

  function syncCardZoomButton(boardId: string): void {
    const btn = findByAttr("data-card-zoom", boardId);
    if (!btn) return;
    const expanded = cardActualZoom.has(boardId);
    btn.classList.toggle("active", expanded);
    btn.setAttribute("aria-pressed", expanded ? "true" : "false");
    btn.textContent = expanded ? label("cardZoomFit", "Fit") : label("zoomActual", "1:1");
    const tip = expanded
      ? label("cardZoomFitTip", "Fit to width")
      : label("cardZoomActualTip", "Expand 1:1 to pan horizontally");
    btn.title = tip;
    btn.setAttribute("aria-label", tip);
  }

  function layoutDeckCard(board: ShareBoardMeta): void {
    const wrap = findByAttr("data-deck-wrap", board.id);
    const scaleBox = findByAttr("data-deck-scale", board.id);
    if (!wrap || !scaleBox) return;
    const width = board.width || 1440;
    const isPhone = width <= 520;
    const cardExpanded = cardActualZoom.has(board.id);
    const useActual = state.zoom === "actual" || cardExpanded;
    wrap.classList.toggle("card-actual", cardExpanded);
    syncCardZoomButton(board.id);
    if (board.isImage) {
      const img = wrap.querySelector<HTMLImageElement>("img.deck-image");
      if (!img) return;
      wrap.classList.toggle("actual", useActual);
      wrap.classList.toggle("phone", !useActual && isPhone);
      if (useActual) {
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
    if (useActual) {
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

  function toggleCardZoom(boardId: string): void {
    if (cardActualZoom.has(boardId)) cardActualZoom.delete(boardId);
    else cardActualZoom.add(boardId);
    const idx = boardIndexOf(boards, boardId);
    if (idx >= 0) layoutDeckCard(boards[idx]!);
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
    liveReview.syncBoardSelection(id);
    deps.markActive();
    deps.updateMobileBar();
    if (typeof card.scrollIntoView === "function") {
      card.scrollIntoView({ behavior: smooth ? "smooth" : "auto", block: "start" });
    }
    card.classList.remove("flash");
    void card.offsetWidth;
    card.classList.add("flash");
    window.setTimeout(() => card.classList.remove("flash"), 700);
  }

  function selectDeck(boardId: string | null, pushHash: boolean): void {
    const targetId =
      boardId && boardIndexOf(boards, boardId) >= 0
        ? boardId
        : state.boardId && boardIndexOf(boards, state.boardId) >= 0
          ? state.boardId
          : boards[0]?.id ?? null;
    state.boardId = targetId;
    deps.showView("deck");
    document.title = data.title;
    if (pushHash) deps.setHash(targetId ? `#deck=${encodeURIComponent(targetId)}` : "#deck");
    layoutDeck();
    const deckFrames = document.querySelectorAll<HTMLIFrameElement>("iframe.deck-frame");
    for (let i = 0; i < deckFrames.length; i += 1) requestFrameSize(deckFrames[i]!);
    if (boardId) scrollDeckToBoard(boardId, pushHash, !pushHash);
    if (mobileDrawer) mobileDrawer.hidden = true;
  }

  function syncMobileZoomLabel(effectiveScale?: number): void {
    if (!mZoomResetBtn) return;
    if (singleZoomCustom !== null) {
      mZoomResetBtn.textContent = `${Math.round(singleZoomCustom * 100)}%`;
      mZoomResetBtn.classList.add("active");
    } else if (state.zoom === "actual") {
      mZoomResetBtn.textContent = "100%";
      mZoomResetBtn.classList.add("active");
    } else {
      mZoomResetBtn.textContent =
        effectiveScale !== undefined && effectiveScale < 0.99
          ? `${Math.round(effectiveScale * 100)}%`
          : label("zoomFit", "Fit");
      mZoomResetBtn.classList.remove("active");
    }
  }

  function layoutBoard(): void {
    const board = currentBoard();
    if (!board || state.view !== "board" || !stageWrap || !frameScale || !canvasScroll) return;
    const width = board.width || 1440;
    const isPhone = width <= 520;
    const rect = canvasScroll.getBoundingClientRect();
    const padX = isPhone ? 24 : rect.width < 640 ? 16 : 40;
    const padY = 40;
    const availW = Math.max(200, (rect.width || window.innerWidth) - padX);
    const availH = Math.max(200, (rect.height || window.innerHeight) - padY);

    if (board.isImage && stageImage) {
      if (singleZoomCustom !== null) {
        const scaledW = Math.round(width * singleZoomCustom);
        stageWrap.classList.add("actual");
        stageWrap.classList.remove("phone");
        frameScale.style.width = `${scaledW}px`;
        frameScale.style.height = "auto";
        stageImage.style.width = `${scaledW}px`;
        syncMobileZoomLabel(singleZoomCustom);
        return;
      }
      stageWrap.classList.toggle("actual", state.zoom === "actual");
      stageWrap.classList.toggle("phone", state.zoom !== "actual" && isPhone);
      if (state.zoom === "actual") {
        frameScale.style.width = `${width}px`;
        frameScale.style.height = "auto";
        stageImage.style.width = `${width}px`;
        syncMobileZoomLabel(1);
      } else {
        const maxW = Math.max(200, Math.min(width, availW));
        frameScale.style.width = `${Math.round(maxW)}px`;
        frameScale.style.height = "auto";
        stageImage.style.width = "100%";
        syncMobileZoomLabel(maxW / width);
      }
      return;
    }
    if (!frame) return;
    const baseHeight = board.height || (isPhone ? 844 : 900);
    const measured = measuredHeights[board.id] || 0;
    const height = Math.min(24000, Math.max(baseHeight, measured));
    if (singleZoomCustom !== null) {
      const z = singleZoomCustom;
      stageWrap.classList.remove("phone");
      stageWrap.classList.toggle("actual", width * z > availW);
      frame.style.width = `${width}px`;
      frame.style.height = `${height}px`;
      frame.style.transform = z === 1 ? "none" : `scale(${z})`;
      frameScale.style.width = `${Math.round(width * z)}px`;
      frameScale.style.height = `${Math.round(height * z)}px`;
      syncMobileZoomLabel(z);
      return;
    }
    if (state.zoom === "actual") {
      stageWrap.classList.remove("phone");
      stageWrap.classList.add("actual");
      frame.style.width = `${width}px`;
      frame.style.height = `${height}px`;
      frame.style.transform = "none";
      frameScale.style.width = `${width}px`;
      frameScale.style.height = `${height}px`;
      syncMobileZoomLabel(1);
      return;
    }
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
    syncMobileZoomLabel(scale);
  }

  function setZoom(zoom: ShareZoomMode): void {
    state.zoom = zoom;
    singleZoomCustom = null;
    zoomFit?.classList.toggle("active", zoom === "fit");
    zoomActual?.classList.toggle("active", zoom === "actual");
    layoutBoard();
    layoutDeck();
  }

  function stepSingleZoom(delta: number): void {
    const board = currentBoard();
    if (!board || state.view !== "board") return;
    const width = board.width || 1440;
    const rect = canvasScroll?.getBoundingClientRect();
    const availW = Math.max(200, (rect?.width || window.innerWidth) - 24);
    const fitScale = Math.max(0.25, Math.min(1, availW / width));
    const current = singleZoomCustom ?? (state.zoom === "actual" ? 1 : fitScale);
    const next = Math.max(0.5, Math.min(3.0, Math.round((current + delta) * 100) / 100));
    singleZoomCustom = next;
    layoutBoard();
  }

  function selectBoard(id: string, pushHash: boolean): void {
    const idx = boardIndexOf(boards, id);
    if (idx < 0) return;
    const board = boards[idx]!;
    state.boardId = id;
    liveReview.syncBoardSelection(id);
    singleZoomCustom = null;
    deps.showView("board");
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
        requestFrameSize(frame);
      }
    }
    if (boardTitle) boardTitle.textContent = board.title;
    if (boardNote) boardNote.textContent = board.note || "";
    if (boardPos) boardPos.textContent = `${idx + 1} / ${boards.length}`;
    if (prevBtn) prevBtn.disabled = idx <= 0;
    if (nextBtn) nextBtn.disabled = idx >= boards.length - 1;
    if (openBoard) openBoard.href = board.src;
    document.title = `${board.title} · ${data.title}`;
    if (pushHash) deps.setHash(`#board=${encodeURIComponent(id)}`);
    if (canvasScroll) {
      canvasScroll.scrollTop = 0;
      canvasScroll.scrollLeft = 0;
    }
    layoutBoard();
    if (mobileDrawer) mobileDrawer.hidden = true;
  }

  function step(delta: number): void {
    let idx = boardIndexOf(boards, state.boardId);
    if (idx < 0 && boards.length) idx = 0;
    if ((state.view !== "board" && state.view !== "deck") || idx < 0) return;
    const next = idx + delta;
    if (next >= 0 && next < boards.length) {
      const nextBoard = boards[next]!;
      if (state.view === "deck") {
        scrollDeckToBoard(nextBoard.id, true);
        deps.setHash(`#deck=${encodeURIComponent(nextBoard.id)}`);
      } else {
        selectBoard(nextBoard.id, true);
      }
    }
  }

  function selectOverview(pushHash: boolean): void {
    state.boardId = null;
    deps.showView("overview");
    document.title = data.title;
    if (pushHash) deps.setHash("#overview");
    if (mobileDrawer) mobileDrawer.hidden = true;
  }

  // ---- Attached Report Rendering (Markdown / HTML / Compare) ------------------------------------
  function renderCompare(body: CompareReportBody): string {
    const verdict = deriveShareCompareVerdict(body.verdict, label);
    const parts: string[] = ['<div class="compare-wrap">'];
    parts.push(
      `<div class="panel"><div class="compare-head"><span class="tag ${verdict.toneClass}">${escapeShareHtml(verdict.text)}</span>${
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
    article.innerHTML =
      typeof report.contentHtml === "string" ? report.contentHtml : renderMarkdownToHtml(report.content);
    reportBody.appendChild(article);
  }

  function selectReport(id: string, pushHash: boolean): void {
    const found = reports.find((r) => r.id === id) ?? null;
    if (!found) return;
    state.reportId = id;
    deps.showView("report");
    renderReport(found);
    if (reportBody?.parentElement) reportBody.parentElement.scrollTop = 0;
    document.title = `${found.title} · ${data.title}`;
    if (pushHash) deps.setHash(`#report=${encodeURIComponent(id)}`);
    if (mobileDrawer) mobileDrawer.hidden = true;
  }

  function rerenderActiveCompareReport(): void {
    if (state.view === "report" && state.reportId) {
      const activeReport = reports.find((r) => r.id === state.reportId);
      if (activeReport && activeReport.format === "compare") {
        renderReport(activeReport);
      }
    }
  }

  function toggleComments(): void {
    if (!commentsDrawer) return;
    commentsDrawer.hidden = !commentsDrawer.hidden;
    if (!commentsDrawer.hidden) liveReview.syncBoardSelection(state.boardId);
    commentsToggle?.classList.toggle("active", !commentsDrawer.hidden);
  }

  function toggleSidebar(): void {
    document.body.classList.toggle("sidebar-collapsed");
    layoutBoard();
    layoutDeck();
  }

  function applyCommentFilter(next: "all" | "pending" | "resolved"): void {
    commentFilter = next;
    if (!commentsDrawer) return;
    const btns = commentsDrawer.querySelectorAll<HTMLElement>("[data-comment-filter]");
    for (let i = 0; i < btns.length; i += 1) {
      const active = btns[i]!.getAttribute("data-comment-filter") === commentFilter;
      btns[i]!.classList.toggle("active", active);
      btns[i]!.setAttribute("aria-pressed", active ? "true" : "false");
    }
    const cards = commentsDrawer.querySelectorAll<HTMLElement>(".comment-card");
    let visibleCount = 0;
    for (let j = 0; j < cards.length; j += 1) {
      const card = cards[j]!;
      const st = card.getAttribute("data-comment-status") ?? "pending";
      const show = commentFilter === "all" || st === commentFilter;
      card.hidden = !show;
      if (show) visibleCount += 1;
    }
    const emptyEl = getEl<HTMLElement>("comments-empty-filter");
    if (emptyEl) emptyEl.hidden = visibleCount > 0;
  }

  function hideDrawersOnNav(fromComments: boolean): void {
    if (mobileDrawer) mobileDrawer.hidden = true;
    if (fromComments && commentsDrawer && window.innerWidth < 900) {
      commentsDrawer.hidden = true;
      commentsToggle?.classList.remove("active");
    }
  }

  function closeDrawers(): boolean {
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
  }

  function onMeasuredHeight(boardId: string): void {
    if (state.view === "board" && state.boardId === boardId) layoutBoard();
    if (state.view === "deck") {
      const idx = boardIndexOf(boards, boardId);
      if (idx >= 0) layoutDeckCard(boards[idx]!);
      if (pendingDeckAnchor && Date.now() < pendingDeckAnchorUntil) {
        const anchorCard = findByAttr("data-deck-board", pendingDeckAnchor);
        if (anchorCard && typeof anchorCard.scrollIntoView === "function") {
          suppressSpyUntil = Date.now() + 450;
          anchorCard.scrollIntoView({ behavior: "auto", block: "start" });
        }
      }
    }
  }

  // ---- Control bindings (prev/next, drawers, zoom, swipe, scroll-spy, resize) -------------------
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

  boardLightboxBtn?.addEventListener("click", () => {
    if (state.boardId) deps.openLightbox(state.boardId);
  });
  mBoardLightboxBtn?.addEventListener("click", () => {
    if (state.boardId) deps.openLightbox(state.boardId);
  });
  mZoomOutBtn?.addEventListener("click", () => stepSingleZoom(-0.25));
  mZoomInBtn?.addEventListener("click", () => stepSingleZoom(0.25));
  mZoomResetBtn?.addEventListener("click", () => {
    if (singleZoomCustom !== null || state.zoom === "actual") {
      singleZoomCustom = null;
      setZoom("fit");
    } else {
      singleZoomCustom = 1;
      layoutBoard();
    }
  });

  if (canvasScroll) {
    let swipeStart: {
      x: number;
      y: number;
      time: number;
      atLeftEdge: boolean;
      atRightEdge: boolean;
      cancelled: boolean;
    } | null = null;
    canvasScroll.addEventListener(
      "touchstart",
      (ev) => {
        if (state.view !== "board" || ev.touches.length !== 1) {
          swipeStart = null;
          return;
        }
        const t = ev.touches[0]!;
        const maxLeft = Math.max(0, canvasScroll.scrollWidth - canvasScroll.clientWidth);
        swipeStart = {
          x: t.clientX,
          y: t.clientY,
          time: Date.now(),
          atLeftEdge: canvasScroll.scrollLeft <= 2,
          atRightEdge: canvasScroll.scrollLeft >= maxLeft - 2,
          cancelled: false,
        };
      },
      { passive: true },
    );
    canvasScroll.addEventListener(
      "touchmove",
      (ev) => {
        if (!swipeStart) return;
        if (ev.touches.length !== 1) swipeStart.cancelled = true;
      },
      { passive: true },
    );
    canvasScroll.addEventListener(
      "touchend",
      (ev) => {
        if (!swipeStart || swipeStart.cancelled || ev.changedTouches.length !== 1) {
          swipeStart = null;
          return;
        }
        const t = ev.changedTouches[0]!;
        const dx = t.clientX - swipeStart.x;
        const dy = t.clientY - swipeStart.y;
        const dt = Date.now() - swipeStart.time;
        const canGoNext = swipeStart.atRightEdge;
        const canGoPrev = swipeStart.atLeftEdge;
        swipeStart = null;
        if (dt < 550 && Math.abs(dx) > 56 && Math.abs(dx) > Math.abs(dy) * 1.6) {
          if (dx < 0 && canGoNext) step(1);
          else if (dx > 0 && canGoPrev) step(-1);
        }
      },
      { passive: true },
    );
    canvasScroll.addEventListener(
      "touchcancel",
      () => {
        swipeStart = null;
      },
      { passive: true },
    );
  }

  if (frame) {
    frame.addEventListener("load", () => {
      deps.bindFrameKeys(frame);
      requestFrameSize(frame);
    });
    requestFrameSize(frame);
  }

  const deckFrames = document.querySelectorAll<HTMLIFrameElement>("iframe.deck-frame");
  for (let i = 0; i < deckFrames.length; i += 1) {
    const df = deckFrames[i]!;
    df.addEventListener("load", () => {
      deps.bindFrameKeys(df);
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
            deps.markActive();
            deps.updateMobileBar();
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

  return {
    layoutDeckCard,
    layoutDeck,
    toggleCardZoom,
    scrollDeckToBoard,
    selectDeck,
    layoutBoard,
    setZoom,
    stepSingleZoom,
    selectBoard,
    step,
    selectOverview,
    selectReport,
    rerenderActiveCompareReport,
    syncLang() {
      for (const board of boards) syncCardZoomButton(board.id);
      syncMobileZoomLabel();
      rerenderActiveCompareReport();
      liveReview.syncLang();
    },
    toggleSidebar,
    toggleComments,
    applyCommentFilter,
    hasCommentsDrawer: () => Boolean(commentsDrawer && (!commentsToggle || !commentsToggle.hidden)),
    containsCommentTarget: (el) => Boolean(commentsDrawer && commentsDrawer.contains(el)),
    hideDrawersOnNav,
    closeDrawers,
    onMeasuredHeight,
    getStageFrame: () => frame,
  };
}
