import { escapeShareHtml } from "./markdown";
import { getEl, type ShareBoardMeta } from "./router";

export interface LiveReviewCommentDto {
  id: string;
  number: number;
  artboardId: string;
  body: string;
  status: "pending" | "sent" | "resolved";
  createdAt: number;
  resolution?: string;
}

export interface LiveReviewController {
  isLive(): boolean;
  syncBoardSelection(boardId: string | null): void;
  syncLang(): void;
  dispose(): void;
}

export interface LiveReviewDeps {
  boards: readonly ShareBoardMeta[];
  label(key: string, fallback?: string): string;
  reapplyCommentFilter(): void;
}

const AUTHOR_STORAGE_KEY = "pn-live-review-author";

export function isLiveReviewDocument(): boolean {
  if (typeof document === "undefined" || typeof location === "undefined") return false;
  if (location.protocol === "file:") return false;
  const meta = document.querySelector<HTMLMetaElement>('meta[name="pn-live-review"]');
  return meta?.getAttribute("content") === "1";
}

function resolveLiveCommentsApiBase(): string {
  const pathname = typeof location === "object" && typeof location.pathname === "string" ? location.pathname : "/";
  if (pathname.endsWith("/")) return `${pathname}api/comments`;
  if (/\.html?$/i.test(pathname)) return `${pathname.replace(/[^/]+$/, "")}api/comments`;
  return `${pathname}/api/comments`;
}

export function createShareLiveReview(deps: LiveReviewDeps): LiveReviewController {
  const live = isLiveReviewDocument();
  if (!live) {
    return {
      isLive: () => false,
      syncBoardSelection: () => undefined,
      syncLang: () => undefined,
      dispose: () => undefined,
    };
  }

  const toggleBtn = getEl<HTMLButtonElement>("comments-toggle");
  const liveDot = getEl<HTMLElement>("comments-live-dot");
  const statusPill = getEl<HTMLElement>("live-review-status");
  const statusText = getEl<HTMLElement>("live-review-status-text");
  const composer = getEl<HTMLElement>("live-review-composer");
  const boardSelect = getEl<HTMLSelectElement>("live-review-board");
  const authorInput = getEl<HTMLInputElement>("live-review-author");
  const bodyInput = getEl<HTMLTextAreaElement>("live-review-body");
  const submitBtn = getEl<HTMLButtonElement>("live-review-submit");
  const feedbackEl = getEl<HTMLElement>("live-review-feedback");
  const commentsList = getEl<HTMLElement>("comments-list");
  const countBadge = getEl<HTMLElement>("comments-count-badge");
  const drawerCount = getEl<HTMLElement>("comments-drawer-count");
  const countAll = getEl<HTMLElement>("comments-count-all");
  const countPending = getEl<HTMLElement>("comments-count-pending");
  const countResolved = getEl<HTMLElement>("comments-count-resolved");

  if (toggleBtn) toggleBtn.hidden = false;
  if (liveDot) liveDot.hidden = false;
  if (statusPill) statusPill.hidden = false;
  if (composer) composer.hidden = false;

  try {
    const savedAuthor = window.localStorage?.getItem(AUTHOR_STORAGE_KEY);
    if (savedAuthor && authorInput && !authorInput.value) {
      authorInput.value = savedAuthor;
    }
  } catch { /* ignore storage restrictions */ }

  let userPickedBoard = false;
  let lastComments: LiveReviewCommentDto[] = [];
  let latestVersion = "";
  let applySeq = 0;
  let source: EventSource | null = null;
  let pollTimer: number | null = null;
  let polling = false;
  let submitting = false;
  let connected = false;
  const apiBase = resolveLiveCommentsApiBase();

  const boardTitleById = new Map<string, string>();
  for (const b of deps.boards) boardTitleById.set(b.id, b.title);

  function setStatus(state: "live" | "connecting" | "offline"): void {
    if (!statusPill || !statusText) return;
    connected = state === "live";
    statusPill.classList.toggle("is-offline", state === "offline");
    if (state === "live") {
      statusText.textContent = deps.label("liveReviewBadge", "Live sync");
    } else if (state === "connecting") {
      statusText.textContent = deps.label("liveReviewConnecting", "Connecting…");
    } else {
      statusText.textContent = deps.label("liveReviewOffline", "Offline");
    }
  }

  function setFeedback(text: string, tone: "neutral" | "ok" | "err" = "neutral"): void {
    if (!feedbackEl) return;
    feedbackEl.textContent = text;
    feedbackEl.classList.toggle("is-ok", tone === "ok");
    feedbackEl.classList.toggle("is-err", tone === "err");
  }

  function renderComments(comments: readonly LiveReviewCommentDto[], version?: string): void {
    if (version && version === latestVersion && lastComments.length === comments.length) return;
    if (version) latestVersion = version;
    lastComments = [...comments];
    const total = comments.length;
    const resolved = comments.filter(c => c.status === "resolved").length;
    const pending = total - resolved;

    if (countBadge) countBadge.textContent = String(total);
    if (drawerCount) drawerCount.textContent = String(total);
    if (countAll) countAll.textContent = String(total);
    if (countPending) countPending.textContent = String(pending);
    if (countResolved) countResolved.textContent = String(resolved);

    if (!commentsList) return;
    if (total === 0) {
      commentsList.innerHTML = `<div class="empty-state" data-i18n="noComments">${escapeShareHtml(deps.label("noComments", "No comments yet"))}</div>`;
      return;
    }

    const html = comments.map((comment) => {
      const isResolved = comment.status === "resolved";
      const statusKey = isResolved ? "commentResolved" : comment.status === "sent" ? "commentSent" : "commentPending";
      const statusLabel = deps.label(statusKey, comment.status);
      const boardTitle = boardTitleById.get(comment.artboardId);
      const boardBtn = boardTitle
        ? `<button type="button" class="comment-board" data-goto="board" data-id="${escapeShareHtml(comment.artboardId)}">${escapeShareHtml(boardTitle)}</button>`
        : "";
      const resolutionBlock = comment.resolution
        ? `<div class="resolution-note"><span data-i18n="resolutionResult">${escapeShareHtml(deps.label("resolutionResult", "Resolution"))}</span>${escapeShareHtml(comment.resolution)}</div>`
        : "";
      const safeNum = escapeShareHtml(String(Number.isFinite(Number(comment.number)) ? Math.trunc(Number(comment.number)) : 0));
      return `<article class="comment-card" data-comment-status="${isResolved ? "resolved" : "pending"}">
  <div class="comment-head"><span class="comment-number mono">#${safeNum}</span><span class="tag ${isResolved ? "tag-success" : "tag-warning"}" data-i18n="${statusKey}">${escapeShareHtml(statusLabel)}</span>${boardBtn}</div>
  <p class="comment-body">${escapeShareHtml(comment.body)}</p>
  ${resolutionBlock}
</article>`;
    }).join("\n");

    commentsList.innerHTML = `${html}\n<div class="empty-state" id="comments-empty-filter" data-i18n="noMatchingComments" hidden>${escapeShareHtml(deps.label("noMatchingComments", "No matching comments"))}</div>`;
    deps.reapplyCommentFilter();
  }

  async function fetchSnapshot(): Promise<void> {
    const reqSeq = ++applySeq;
    try {
      const res = await fetch(apiBase, { cache: "no-store" });
      if (!res.ok) return;
      const json = await res.json() as { comments?: LiveReviewCommentDto[]; version?: string };
      if (reqSeq < applySeq) return; // Ignore stale snapshot superseded by newer SSE/POST update
      if (Array.isArray(json.comments)) renderComments(json.comments, json.version);
    } catch { /* ignore transient network failures */ }
  }

  function startFallbackPoll(): void {
    if (polling) return;
    polling = true;
    const scheduleNext = () => {
      if (!polling) return;
      pollTimer = window.setTimeout(() => {
        pollTimer = null;
        if (!polling) return;
        void fetchSnapshot().finally(scheduleNext);
      }, 4000);
    };
    scheduleNext();
  }

  function stopFallbackPoll(): void {
    polling = false;
    if (pollTimer !== null) {
      window.clearTimeout(pollTimer);
      pollTimer = null;
    }
  }

  function connectStream(): void {
    if (typeof EventSource !== "function") {
      setStatus("live");
      void fetchSnapshot();
      startFallbackPoll();
      return;
    }
    setStatus("connecting");
    try {
      source = new EventSource(`${apiBase}/stream`);
      source.addEventListener("comments", (ev) => {
        try {
          const payload = JSON.parse((ev as MessageEvent<string>).data) as { comments?: LiveReviewCommentDto[]; version?: string };
          setStatus("live");
          stopFallbackPoll();
          applySeq += 1;
          if (Array.isArray(payload.comments)) renderComments(payload.comments, payload.version);
        } catch { /* ignore malformed SSE payload */ }
      });
      source.onopen = () => {
        setStatus("live");
        stopFallbackPoll();
      };
      source.onerror = () => {
        setStatus("offline");
        startFallbackPoll();
      };
    } catch {
      setStatus("offline");
      startFallbackPoll();
    }
  }

  async function submitComment(): Promise<void> {
    if (submitting || !bodyInput || !submitBtn) return;
    const text = bodyInput.value.trim();
    if (!text) {
      bodyInput.focus();
      return;
    }
    const author = authorInput?.value.trim() ?? "";
    const artboardId = boardSelect?.value || deps.boards[0]?.id || undefined;
    try {
      if (author && window.localStorage) window.localStorage.setItem(AUTHOR_STORAGE_KEY, author);
    } catch { /* ignore */ }

    submitting = true;
    submitBtn.disabled = true;
    submitBtn.textContent = deps.label("liveReviewSending", "Sending…");
    setFeedback("");

    try {
      const res = await fetch(apiBase, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Design-Review": "1",
        },
        body: JSON.stringify({
          ...(artboardId ? { artboardId } : {}),
          ...(author ? { author } : {}),
          body: text,
        }),
      });
      const json = await res.json().catch(() => ({})) as {
        error?: string;
        comments?: LiveReviewCommentDto[];
        version?: string;
      };
      if (!res.ok) {
        setFeedback(json.error || deps.label("liveReviewFailed", "Failed to send"), "err");
        return;
      }
      applySeq += 1;
      if (Array.isArray(json.comments)) renderComments(json.comments, json.version);
      bodyInput.value = "";
      userPickedBoard = false;
      setFeedback(deps.label("liveReviewSent", "Synced to Desktop Canvas"), "ok");
      window.setTimeout(() => {
        if (feedbackEl?.classList.contains("is-ok")) setFeedback("");
      }, 3200);
    } catch {
      setFeedback(deps.label("liveReviewFailed", "Failed to send"), "err");
    } finally {
      submitting = false;
      submitBtn.disabled = false;
      submitBtn.textContent = deps.label("liveReviewSubmit", "Send note");
    }
  }

  boardSelect?.addEventListener("change", () => {
    userPickedBoard = true;
  });
  submitBtn?.addEventListener("click", () => {
    void submitComment();
  });
  bodyInput?.addEventListener("keydown", (ev) => {
    if ((ev.metaKey || ev.ctrlKey) && ev.key === "Enter") {
      ev.preventDefault();
      void submitComment();
    }
  });

  const dispose = (): void => {
    source?.close();
    source = null;
    stopFallbackPoll();
  };
  window.addEventListener("pagehide", dispose, { once: true });
  window.addEventListener("beforeunload", dispose, { once: true });

  void fetchSnapshot();
  connectStream();

  return {
    isLive: () => true,
    syncBoardSelection(boardId: string | null) {
      if (!boardSelect || !boardId || userPickedBoard) return;
      if (boardTitleById.has(boardId)) boardSelect.value = boardId;
    },
    syncLang() {
      setStatus(connected ? "live" : "offline");
      if (submitBtn && !submitting) {
        submitBtn.textContent = deps.label("liveReviewSubmit", "Send note");
      }
      if (lastComments.length > 0) renderComments(lastComments);
    },
    dispose,
  };
}
