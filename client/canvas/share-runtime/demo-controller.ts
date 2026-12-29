import {
  boardIndexOf,
  copyTextToClipboard,
  getEl,
  SHARE_MARK,
  type ShareBoardMeta,
  type ShareState,
} from "./router";

export interface ShareDemoControllerDeps {
  boards: readonly ShareBoardMeta[];
  state: ShareState;
  label(key: string, fallback?: string): string;
  showView(view: "demo"): void;
  setHash(hash: string): void;
  markActive(): void;
  bindFrameKeys(frame: HTMLIFrameElement | null): void;
  onExitToDeck(boardId: string | null): void;
}

export interface ShareDemoController {
  loadDemoBoard(id: string, recordHistory: boolean): void;
  selectDemo(id: string | null, pushHash: boolean): void;
  handleDemoStateUpdate(nextState: Record<string, unknown>): void;
  closeMoreIfOpen(): boolean;
  onDocumentClick(raw: Element): void;
  getDemoFrame(): HTMLIFrameElement | null;
}

export function createShareDemoController(deps: ShareDemoControllerDeps): ShareDemoController {
  const { boards, state, label } = deps;

  const modeDemoBtn = getEl<HTMLButtonElement>("mode-demo");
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
  const demoMoreBtn = getEl<HTMLButtonElement>("demo-more-btn");
  const demoSecondary = getEl<HTMLElement>("demo-secondary");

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
  let demoMoreOpen = false;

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

  function syncDemoMore(): void {
    demoSecondary?.classList.toggle("is-open", demoMoreOpen);
    demoMoreBtn?.classList.toggle("active", demoMoreOpen);
    demoMoreBtn?.setAttribute("aria-expanded", demoMoreOpen ? "true" : "false");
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
    const idx = boardIndexOf(boards, id);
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
    deps.markActive();
  }

  function selectDemo(id: string | null, pushHash: boolean): void {
    const targetId = id && boardIndexOf(boards, id) >= 0 ? id : defaultDemoBoardId();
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
    deps.showView("demo");
    loadDemoBoard(targetId, true);
    if (pushHash) deps.setHash(`#demo=${encodeURIComponent(targetId)}`);
  }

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
    demoMoreOpen = false;
    syncDemoMore();
    if (demoCapsule) demoCapsule.hidden = true;
    if (demoExpand) demoExpand.hidden = false;
  });
  demoExpand?.addEventListener("click", () => {
    if (demoCapsule) demoCapsule.hidden = false;
    if (demoExpand) demoExpand.hidden = true;
  });
  demoMoreBtn?.addEventListener("click", (ev) => {
    ev.stopPropagation();
    demoMoreOpen = !demoMoreOpen;
    syncDemoMore();
  });
  demoExitBtn?.addEventListener("click", () => deps.onExitToDeck(state.boardId));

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
    deps.bindFrameKeys(demoFrame);
    postDemoMotion(false);
    try {
      demoFrame.contentWindow?.postMessage({ mark: SHARE_MARK, type: "dc-state-sync", state: demoState }, "*");
    } catch {
      // Ignore detached frame.
    }
  });

  return {
    loadDemoBoard,
    selectDemo,
    handleDemoStateUpdate(nextState) {
      demoState = nextState;
      persistDemoState();
    },
    closeMoreIfOpen() {
      if (!demoMoreOpen) return false;
      demoMoreOpen = false;
      syncDemoMore();
      return true;
    },
    onDocumentClick(raw) {
      if (demoMoreOpen && !raw.closest("#demo-capsule")) {
        demoMoreOpen = false;
        syncDemoMore();
      }
    },
    getDemoFrame: () => demoFrame,
  };
}
