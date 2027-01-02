import { SHARE_RUNTIME_SOURCE } from "../canvas/generated/share-runtime-source";
import { isRawInternalId, sanitizeDisplayTitle, shortEntityTag } from "../display-labels";
import { escapeHtml, safeJsonForScript } from "../html-utils";
import { PRECISION_TOKENS_CSS } from "../precision-tokens";
import type { ExportSnapshot, ReportArtboard, ReportDesign } from "../report";
import {
  actorLabelKey,
  artboardSrc,
  buildSharePayload,
  displayReportTitle,
  formatShareDate,
  formatTaskRefDisplay,
  isImageArtboard,
  isNearDuplicateSubtitle,
  stripLeadingNumber,
  type DesignShareRenderOptions,
  type ShareHtmlLang,
  type ShareLabels,
  type StageGroup,
} from "./payload";
import { SHARE_PAGE_CSS } from "./styles";

function renderNavGroup(groups: StageGroup[], design: ReportDesign, L: ShareLabels, reportKindLabels: Record<string, string>): string {
  let seq = 0;
  const stageMarkup = groups.map((group, index) => {
    const number = String(index + 1).padStart(2, "0");
    const stageTitle = group.stage.title.startsWith(number) || /^\d/.test(group.stage.title) ? group.stage.title : `${number} ${group.stage.title}`;
    const singleNearDup = group.artboards.length === 1 && isNearDuplicateSubtitle(group.stage.title, group.artboards[0]!.title);
    const boards = group.artboards.length
      ? group.artboards.map(artboard => {
          seq += 1;
          const idxLabel = String(seq).padStart(2, "0");
          const displayTitle = stripLeadingNumber(artboard.title);
          return `<button type="button" class="nav-item nav-board" data-goto="board" data-id="${escapeHtml(artboard.id)}" title="${escapeHtml(artboard.title)}"><span class="nav-seq mono">${idxLabel}</span><span class="nav-label">${escapeHtml(displayTitle)}</span></button>`;
        }).join("")
      : `<div class="nav-empty" data-i18n="navEmpty">${L.navEmpty}</div>`;
    return `<div class="nav-stage">
  ${singleNearDup ? "" : `<div class="nav-stage-title">${escapeHtml(stageTitle)}</div>`}
  ${boards}
</div>`;
  }).join("\n");
  const reports = design.reports?.length
    ? `<div class="nav-stage">
  <div class="nav-stage-title" data-i18n="attachedReports">${L.attachedReports}</div>
  ${design.reports.map(report => `<button type="button" class="nav-item nav-report" data-goto="report" data-id="${escapeHtml(report.id)}"><span class="nav-label">${escapeHtml(displayReportTitle(report))}</span><span class="nav-kind" data-report-kind="${escapeHtml(report.kind)}">${escapeHtml(reportKindLabels[report.kind] ?? report.kind)}</span></button>`).join("")}
</div>`
    : "";
  return `<button type="button" class="nav-item nav-overview" data-goto="overview"><span class="nav-seq mono">00</span><span class="nav-label" data-i18n="navOverview">${L.navOverview}</span></button>
<div class="nav-divider" aria-hidden="true"></div>
${stageMarkup}
${reports}`;
}

function renderDeckHtml(design: ReportDesign, groups: StageGroup[], L: ShareLabels): string {
  const ordered: Array<{ artboard: ReportArtboard; stageTitle: string | null }> = [];
  for (const group of groups) {
    for (const artboard of group.artboards) {
      ordered.push({
        artboard,
        stageTitle: group.stage.title && !isNearDuplicateSubtitle(group.stage.title, artboard.title) ? group.stage.title : null,
      });
    }
  }
  const total = ordered.length;
  const overview = design.overview;
  const summary = overview?.goal ?? overview?.summary ?? design.description ?? "";
  const hasOverview = Boolean(summary || (design.workflow?.decisions?.length ?? 0) > 0 || (overview?.inScope?.length ?? 0) > 0);
  const hero = summary || hasOverview
    ? `<header class="deck-hero">
  <div class="deck-hero-main">
    <div class="deck-hero-title-row"><h2>${escapeHtml(design.title || L.stageFallback)}</h2><span class="chip mono" data-i18n="deckCountSuffix" data-i18n-prefix="${total}">${total}${L.deckCountSuffix}</span></div>
    ${summary ? `<p class="deck-hero-desc">${escapeHtml(summary)}</p>` : ""}
  </div>
  ${hasOverview ? `<button type="button" class="btn-sec" data-goto="overview" data-i18n="deckViewOverview">${L.deckViewOverview}</button>` : ""}
</header>`
    : "";
  if (!total) return `${hero}<div class="empty-state" data-i18n="emptyOverview">${L.emptyOverview}</div>`;
  const cards = ordered.map(({ artboard, stageTitle }, index) => {
    const src = artboardSrc(artboard, design);
    const asImage = isImageArtboard(artboard, src);
    const frameLoading = index >= 2 ? ' loading="lazy"' : "";
    const num = `${String(index + 1).padStart(2, "0")}/${String(total).padStart(2, "0")}`;
    const displayTitle = stripLeadingNumber(artboard.title);
    const mediaHtml = asImage
      ? `<img class="deck-image" alt="${escapeHtml(artboard.title)}" src="${escapeHtml(src)}" data-board-id="${escapeHtml(artboard.id)}"${frameLoading}>`
      : `<iframe class="deck-frame" title="${escapeHtml(artboard.title)}" sandbox="allow-scripts"${frameLoading} src="${escapeHtml(src)}" data-board-id="${escapeHtml(artboard.id)}"></iframe>`;
    const wideBoard = (artboard.width ?? 1440) > 520;
    return `<article class="deck-card" id="deck-card-${escapeHtml(artboard.id)}" data-deck-board="${escapeHtml(artboard.id)}">
  <div class="deck-card-head">
    <span class="deck-num mono">${num}</span>
    <div class="deck-card-meta">
      <h3>${escapeHtml(displayTitle)}</h3>
      ${stageTitle ? `<span class="deck-card-sub">${escapeHtml(stageTitle)}</span>` : ""}
    </div>
    <div class="deck-card-actions">
      ${wideBoard ? `<button type="button" class="card-pill-btn mono" data-card-zoom="${escapeHtml(artboard.id)}" aria-pressed="false" data-i18n-title="cardZoomActualTip" data-i18n-aria="cardZoomActualTip" title="${L.cardZoomActualTip}" aria-label="${L.cardZoomActualTip}">${L.zoomActual}</button>` : ""}
      <button type="button" class="card-icon-btn" data-lightbox-board="${escapeHtml(artboard.id)}" data-i18n-title="lightboxOpen" data-i18n-aria="lightboxOpen" title="${L.lightboxOpen}" aria-label="${L.lightboxOpen}">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m21 21-4.3-4.3"/><path d="M11 8v6"/><path d="M8 11h6"/></svg>
      </button>
      <button type="button" class="card-icon-btn" data-copy-board="${escapeHtml(artboard.id)}" data-i18n-title="deckCopyLink" data-i18n-aria="deckCopyLink" title="${L.deckCopyLink}" aria-label="${L.deckCopyLink}">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg>
      </button>
      <button type="button" class="card-icon-btn" data-single-board="${escapeHtml(artboard.id)}" data-i18n-title="deckOpenSingle" data-i18n-aria="deckOpenSingle" title="${L.deckOpenSingle}" aria-label="${L.deckOpenSingle}">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="15 3 21 3 21 9"/><polyline points="9 21 3 21 3 15"/><line x1="21" x2="14" y1="3" y2="10"/><line x1="3" x2="10" y1="21" y2="14"/></svg>
      </button>
      <a class="card-icon-btn" href="${escapeHtml(src)}" target="_blank" rel="noopener" data-i18n-title="openNewWindow" data-i18n-aria="openNewWindow" title="${L.openNewWindow}" aria-label="${L.openNewWindow}">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 3h6v6"/><path d="M10 14 21 3"/><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/></svg>
      </a>
    </div>
  </div>
  <div class="deck-stage-wrap" data-deck-wrap="${escapeHtml(artboard.id)}">
    <div class="deck-frame-scale" data-deck-scale="${escapeHtml(artboard.id)}">
      ${mediaHtml}
    </div>
  </div>
</article>`;
  }).join("\n");
  return `${hero}\n${cards}`;
}

function renderOverviewHtml(
  design: ReportDesign,
  groups: StageGroup[],
  L: ShareLabels,
  lang: ShareHtmlLang,
  reportKindLabels: Record<string, string>,
  noteTitles: ReadonlyMap<string, string>,
): string {
  const overview = design.overview;
  const summary = overview?.summary ?? overview?.goal ?? design.description ?? "";
  const goal = overview?.goal ?? "";
  const audience = overview?.audience ?? "";
  const inScope = overview?.inScope?.length ? overview.inScope : overview?.goals ?? [];
  const outOfScope = overview?.outOfScope?.length ? overview.outOfScope : overview?.nonGoals ?? [];
  const cards: string[] = [];

  const delivery = design.workflow?.delivery ?? null;
  if (delivery) {
    const actorKey = actorLabelKey(delivery.actor ?? design.workflow?.lastActor);
    const metaItems: string[] = [];
    if (delivery.deliveredAt) {
      metaItems.push(`<span class="delivery-meta-item"><span class="delivery-meta-key" data-i18n="deliveryTime">${L.deliveryTime}</span><span class="mono">${escapeHtml(formatShareDate(delivery.deliveredAt, lang))}</span></span>`);
    }
    if (delivery.commit) {
      metaItems.push(`<span class="delivery-meta-item"><span class="delivery-meta-key" data-i18n="deliveryCommit">${L.deliveryCommit}</span><code class="mono">${escapeHtml(delivery.commit.slice(0, 12))}</code></span>`);
    }
    if (delivery.branch) {
      metaItems.push(`<span class="delivery-meta-item"><span class="delivery-meta-key" data-i18n="deliveryBranch">${L.deliveryBranch}</span><code class="mono">${escapeHtml(delivery.branch)}</code></span>`);
    }
    if (delivery.taskId) {
      const deliveryWithTitle = delivery as typeof delivery & { taskTitle?: unknown };
      const taskDisplay = formatTaskRefDisplay(delivery.taskId, deliveryWithTitle.taskTitle, noteTitles);
      metaItems.push(`<span class="delivery-meta-item"><span class="delivery-meta-key" data-i18n="deliveryTask">${L.deliveryTask}</span><code${taskDisplay.mono ? ' class="mono"' : ""}>${escapeHtml(taskDisplay.text)}</code></span>`);
    }
    cards.push(`<article class="panel ov-wide delivery-card" data-delivery-record>
  <div class="delivery-head">
    <h2 data-i18n="deliveryRecord">${L.deliveryRecord}</h2>
    <div class="delivery-badges">
      <span class="tag tag-success" data-i18n="delivered">${L.delivered}</span>
      ${actorKey ? `<span class="tag tag-actor" data-i18n="${actorKey}">${L[actorKey]}</span>` : ""}
    </div>
  </div>
  ${delivery.summary ? `<p class="delivery-summary">${escapeHtml(delivery.summary)}</p>` : ""}
  ${metaItems.length ? `<div class="delivery-meta">${metaItems.join("")}</div>` : ""}
</article>`);
  }

  if (goal || summary || audience) {
    const parts: string[] = [];
    if (goal) parts.push(`<div class="ov-block"><div class="ov-label" data-i18n="overviewGoal">${L.overviewGoal}</div><p>${escapeHtml(goal)}</p></div>`);
    if (summary && summary !== goal) parts.push(`<div class="ov-block"><div class="ov-label" data-i18n="overviewSummary">${L.overviewSummary}</div><p>${escapeHtml(summary)}</p></div>`);
    if (audience) parts.push(`<div class="ov-block"><div class="ov-label" data-i18n="overviewAudience">${L.overviewAudience}</div><p>${escapeHtml(audience)}</p></div>`);
    cards.push(`<article class="panel ov-wide"><h2 data-i18n="overviewGoalSummary">${L.overviewGoalSummary}</h2>${parts.join("")}</article>`);
  }
  if (inScope.length || outOfScope.length) {
    cards.push(`<div class="ov-grid">
  ${inScope.length ? `<article class="panel"><h2 data-i18n="scope">${L.scope}</h2><ul class="check-list">${inScope.map(item => `<li>${escapeHtml(item)}</li>`).join("")}</ul></article>` : ""}
  ${outOfScope.length ? `<article class="panel"><h2 data-i18n="outOfScope">${L.outOfScope}</h2><ul class="check-list muted-list">${outOfScope.map(item => `<li>${escapeHtml(item)}</li>`).join("")}</ul></article>` : ""}
</div>`);
  }
  const decisions = design.workflow?.decisions ?? [];
  if (decisions.length) {
    const decisionCards = decisions.map(decision => {
      const resolved = decision.status !== "open";
      const statusKey = decision.status === "converged"
        ? "converged"
        : decision.status === "dropped"
          ? "dropped"
          : decision.status === "resolved"
            ? "decided"
            : "pendingDecision";
      const statusLabel = L[statusKey];
      const actorKey = actorLabelKey(decision.actor);
      const options = decision.options.map(option => {
        const chosen = resolved && decision.chosenOptionId === option.id;
        return `<div class="decision-option${chosen ? " chosen" : ""}">
  <div class="decision-option-head"><span class="option-dot">${chosen ? "✓" : ""}</span><span class="option-label">${escapeHtml(option.label)}</span>${option.recommended ? `<span class="tag" data-i18n="recommended">${L.recommended}</span>` : ""}${chosen ? `<span class="tag tag-success" data-i18n="adopted">${L.adopted}</span>` : ""}</div>
  ${option.description ? `<div class="option-desc">${escapeHtml(option.description)}</div>` : ""}
</div>`;
      }).join("");
      const chosenLabel = resolved && decision.chosenOptionId ? decision.options.find(option => option.id === decision.chosenOptionId)?.label : undefined;
      const ev = decision.evidence as (NonNullable<typeof decision.evidence> & { summary?: string; userQuote?: string; reportId?: string; taskTitle?: unknown }) | undefined;
      const evSummary = typeof ev?.note === "string" && ev.note.trim() ? ev.note.trim() : typeof ev?.summary === "string" && ev.summary.trim() ? ev.summary.trim() : "";
      const evQuote = typeof ev?.quote === "string" && ev.quote.trim() ? ev.quote.trim() : typeof ev?.userQuote === "string" && ev.userQuote.trim() ? ev.userQuote.trim() : "";
      const evCommit = typeof ev?.commit === "string" && ev.commit.trim() ? ev.commit.trim() : "";
      const evTaskId = typeof ev?.taskId === "string" && ev.taskId.trim() ? ev.taskId.trim() : "";
      const evReportId = typeof ev?.reportId === "string" && ev.reportId.trim() ? ev.reportId.trim() : "";
      const evFiles = typeof ev?.filesChanged === "number" ? ev.filesChanged : null;
      const evMeta: string[] = [];
      if (evCommit) evMeta.push(`<span class="chip mono"><span data-i18n="evidenceCommit">${L.evidenceCommit}</span> <span>${escapeHtml(evCommit.slice(0, 12))}</span></span>`);
      if (evTaskId) {
        const taskDisplay = formatTaskRefDisplay(evTaskId, ev?.taskTitle, noteTitles);
        evMeta.push(`<span class="chip${taskDisplay.mono ? " mono" : ""}"><span data-i18n="evidenceTask">${L.evidenceTask}</span> <span>${escapeHtml(taskDisplay.text)}</span></span>`);
      }
      if (evFiles !== null) evMeta.push(`<span class="chip mono" data-i18n="evidenceFiles" data-i18n-prefix="${evFiles} ">${evFiles} ${L.evidenceFiles}</span>`);
      if (evReportId) {
        const matchedReport = design.reports?.find(r => r.id === evReportId);
        const reportDisplay = sanitizeDisplayTitle(matchedReport?.title, { allowPlaceholder: true })
          ?? (isRawInternalId(evReportId) ? shortEntityTag(evReportId) : evReportId);
        evMeta.push(
          matchedReport
            ? `<button type="button" class="chip evidence-report-btn" data-goto="report" data-id="${escapeHtml(evReportId)}"><span data-i18n="evidenceReport">${L.evidenceReport}</span> <span>${escapeHtml(reportDisplay)}</span></button>`
            : `<span class="chip mono"><span data-i18n="evidenceReport">${L.evidenceReport}</span> <span>${escapeHtml(reportDisplay)}</span></span>`,
        );
      }
      const hasEvidence = Boolean(evSummary || evQuote || evMeta.length);
      const evidenceHtml = hasEvidence
        ? `<div class="decision-evidence" data-decision-evidence>
  <div class="evidence-head"><span class="evidence-title" data-i18n="decisionEvidence">${L.decisionEvidence}</span>${actorKey ? `<span class="tag tag-actor" data-i18n="${actorKey}">${L[actorKey]}</span>` : ""}</div>
  ${evSummary ? `<div class="evidence-summary">${escapeHtml(evSummary)}</div>` : ""}
  ${evQuote ? `<blockquote class="evidence-quote">${escapeHtml(evQuote)}</blockquote>` : ""}
  ${evMeta.length ? `<div class="evidence-meta">${evMeta.join("")}</div>` : ""}
</div>`
        : "";
      return `<article class="panel decision-card">
  <div class="decision-head"><h3>${escapeHtml(decision.title)}</h3><div class="decision-tags">${actorKey ? `<span class="tag tag-actor" data-i18n="${actorKey}">${L[actorKey]}</span>` : ""}<span class="tag ${resolved ? "tag-success" : "tag-warning"}" data-i18n="${statusKey}">${statusLabel}</span></div></div>
  ${decision.context ? `<p class="muted">${escapeHtml(decision.context)}</p>` : ""}
  ${options ? `<div class="decision-options">${options}</div>` : ""}
  ${!decision.options.length && chosenLabel ? `<p class="chosen-line"><span data-i18n="chosenPrefix">${L.chosenPrefix}</span>${escapeHtml(chosenLabel)}</p>` : ""}
  ${decision.resolutionNote ? `<div class="resolution-note"><span data-i18n="conclusion">${L.conclusion}</span>${escapeHtml(decision.resolutionNote)}</div>` : ""}
  ${evidenceHtml}
</article>`;
    }).join("\n");
    cards.push(`<section class="ov-section"><h2 class="section-title"><span data-i18n="decisions">${L.decisions}</span> <span class="mono muted-inline">${decisions.length}</span></h2><div class="decision-list">${decisionCards}</div></section>`);
  }
  if (groups.length) {
    const stageCards = groups.map((group, index) => {
      const number = String(index + 1).padStart(2, "0");
      const title = group.stage.title.startsWith(number) || /^\d/.test(group.stage.title) ? group.stage.title : `${number} ${group.stage.title}`;
      const boards = group.artboards.length
        ? group.artboards.map(artboard => `<button type="button" class="board-chip" data-goto="board" data-id="${escapeHtml(artboard.id)}">${escapeHtml(artboard.title)}</button>`).join("")
        : `<span class="muted" data-i18n="navEmpty">${L.navEmpty}</span>`;
      return `<article class="panel stage-card">
  <div class="stage-card-head"><h3>${escapeHtml(title)}</h3><span class="muted mono" data-i18n="boardUnit" data-i18n-prefix="${group.artboards.length} ">${group.artboards.length} ${L.boardUnit}</span></div>
  ${group.stage.summary ? `<p class="muted">${escapeHtml(group.stage.summary)}</p>` : ""}
  <div class="board-chips">${boards}</div>
</article>`;
    }).join("\n");
    cards.push(`<section class="ov-section"><h2 class="section-title" data-i18n="chapters">${L.chapters}</h2><div class="stage-list">${stageCards}</div></section>`);
  }
  if (design.reports?.length) {
    const reports = design.reports.map(report => `<button type="button" class="panel report-card" data-goto="report" data-id="${escapeHtml(report.id)}">
  <div class="report-card-head"><h3>${escapeHtml(displayReportTitle(report))}</h3><span class="tag" data-report-kind="${escapeHtml(report.kind)}">${escapeHtml(reportKindLabels[report.kind] ?? report.kind)}</span></div>
  ${report.summary ? `<p class="muted">${escapeHtml(report.summary)}</p>` : ""}
</button>`).join("");
    cards.push(`<section class="ov-section"><h2 class="section-title" data-i18n="attachedReports">${L.attachedReports}</h2><div class="report-list">${reports}</div></section>`);
  }
  if (!cards.length) cards.push(`<div class="empty-state" data-i18n="emptyOverview">${L.emptyOverview}</div>`);
  return cards.join("\n");
}

function renderCommentsHtml(design: ReportDesign, L: ShareLabels): string {
  const comments = design.comments ?? [];
  if (!comments.length) return `<div class="empty-state" data-i18n="noComments">${L.noComments}</div>`;
  const cards = comments.map(comment => {
    const artboard = design.artboards.find(item => item.id === comment.artboardId);
    const isResolved = comment.status === "resolved";
    const statusKey = isResolved ? "commentResolved" : comment.status === "sent" ? "commentSent" : "commentPending";
    return `<article class="comment-card" data-comment-status="${isResolved ? "resolved" : "pending"}">
  <div class="comment-head"><span class="comment-number mono">#${comment.number ?? "·"}</span><span class="tag ${isResolved ? "tag-success" : "tag-warning"}" data-i18n="${statusKey}">${L[statusKey]}</span>${artboard ? `<button type="button" class="comment-board" data-goto="board" data-id="${escapeHtml(artboard.id)}">${escapeHtml(artboard.title)}</button>` : ""}</div>
  <p class="comment-body">${escapeHtml(comment.body)}</p>
  ${comment.resolution ? `<div class="resolution-note"><span data-i18n="resolutionResult">${L.resolutionResult}</span>${escapeHtml(comment.resolution)}</div>` : ""}
</article>`;
  }).join("\n");
  return `${cards}\n<div class="empty-state" id="comments-empty-filter" data-i18n="noMatchingComments" hidden>${L.noMatchingComments}</div>`;
}

/**
 * Thin readable event glue that mounts the compiled TypeScript `SHARE_RUNTIME_SOURCE` engine and
 * wires global keyboard shortcuts and cross-frame postMessage delegation.
 */
const SHARE_BOOTSTRAP_GLUE = `(function () {
  var rt = typeof window.__DC_SHARE_BOOT__ === "function" ? window.__DC_SHARE_BOOT__() : null;
  if (!rt) return;
  var state = rt.state;
  var setShareInk = rt.setShareInk;
  var exitSpatialStory = rt.exitSpatialStory;
  var layoutSpatialNode = rt.layoutSpatialNode;

  function handleKey(event) {
    if (typeof rt.handleOverlayKey === "function" && rt.handleOverlayKey(event)) return;
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    var tag = (event.target && event.target.tagName) || "";
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
    if (event.key === "Escape") {
      if (rt.closeOverlays()) { event.preventDefault(); return; }
      if (rt.isInkActive()) { event.preventDefault(); setShareInk("off"); return; }
      if (state.view === "spatial" && rt.isSpatialStoryActive()) { event.preventDefault(); exitSpatialStory(); return; }
      if (state.view === "demo") { event.preventDefault(); rt.selectDeck(state.boardId, true); return; }
      return;
    }
    if ((event.key === "z" || event.key === "Z") && rt.hasBoards() && typeof rt.openLightbox === "function") {
      event.preventDefault();
      rt.openLightbox(state.boardId);
      return;
    }
    if (event.key === "[") { event.preventDefault(); rt.toggleSidebar(); return; }
    if (event.key === "1") { event.preventDefault(); rt.selectOverview(true); return; }
    if (event.key === "2" && rt.hasBoards()) { event.preventDefault(); rt.selectDeck(null, true); return; }
    if (event.key === "3" && rt.hasBoards()) { event.preventDefault(); rt.selectBoard(state.boardId || rt.firstBoardId() || "", true); return; }
    if (event.key === "4" && rt.hasBoards()) { event.preventDefault(); rt.selectDemo(state.boardId || null, true); return; }
    if (event.key === "5" && rt.hasBoards()) { event.preventDefault(); rt.selectSpatial(false, true); return; }
    if ((event.key === "s" || event.key === "S") && rt.hasBoards()) {
      event.preventDefault();
      if (state.view !== "spatial") {
        rt.selectSpatial(false, true);
        if (!rt.isSpatialStoryActive()) rt.startSpatialStory();
      } else if (rt.isSpatialStoryActive()) {
        exitSpatialStory();
      } else {
        rt.startSpatialStory();
      }
      return;
    }
    if (event.key === "l" || event.key === "L") { event.preventDefault(); rt.toggleShareInk("laser"); return; }
    if (event.key === "d" || event.key === "D") { event.preventDefault(); rt.toggleShareInk("pen"); return; }
    if ((event.key === "c" || event.key === "C") && (rt.isInkActive() || rt.hasInkStrokes())) { event.preventDefault(); rt.clearShareInk(); return; }
    if (state.view === "spatial" && rt.isSpatialStoryActive() && (event.key === " " || event.key === "ArrowRight")) { event.preventDefault(); rt.stepSpatialStory(1); return; }
    if (state.view === "spatial" && rt.isSpatialStoryActive() && event.key === "ArrowLeft") { event.preventDefault(); rt.stepSpatialStory(-1); return; }
    if (state.view === "spatial" && event.key === "0") { event.preventDefault(); rt.fitSpatial(true); return; }
    if (event.key === "f" && (state.view === "deck" || state.view === "board")) { event.preventDefault(); rt.setZoom(state.zoom === "fit" ? "actual" : "fit"); return; }
    if (event.key === "c" && rt.hasCommentsDrawer()) { event.preventDefault(); rt.toggleComments(); return; }
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    if (state.view !== "board" && state.view !== "deck") return;
    event.preventDefault();
    rt.step(event.key === "ArrowRight" ? 1 : -1);
  }

  function findSourceFrame(source) {
    var lightboxFrame = typeof rt.getLightboxFrame === "function" ? rt.getLightboxFrame() : null;
    var demoFrame = rt.getDemoFrame();
    var stageFrame = rt.getStageFrame();
    if (lightboxFrame && source === lightboxFrame.contentWindow) return lightboxFrame;
    if (demoFrame && source === demoFrame.contentWindow) return demoFrame;
    if (stageFrame && source === stageFrame.contentWindow) return stageFrame;
    var list = document.querySelectorAll("iframe.deck-frame, .spatial-node iframe");
    for (var i = 0; i < list.length; i += 1) {
      if (list[i].contentWindow === source) return list[i];
    }
    return null;
  }

  window.addEventListener("message", function (event) {
    var sourceFrame = findSourceFrame(event.source);
    if (!sourceFrame) return;
    var payload = event.data;
    if (!payload || payload.mark !== "design-share/1") return;
    if (payload.type === "demo-exit" || payload.type === "escape") {
      if (rt.closeOverlays()) return;
      if (rt.isInkActive()) { setShareInk("off"); return; }
      if (state.view === "spatial" && rt.isSpatialStoryActive()) { exitSpatialStory(); return; }
      if (state.view === "demo") { rt.selectDeck(state.boardId, true); return; }
      return;
    }
    if (payload.type === "dc-state-update" && payload.state && typeof payload.state === "object" && !Array.isArray(payload.state)) {
      rt.handleDemoStateUpdate(payload.state);
      return;
    }
    if (payload.type === "nav" && (payload.delta === -1 || payload.delta === 1)) {
      if (state.view === "spatial" && rt.isSpatialStoryActive()) {
        rt.stepSpatialStory(payload.delta);
        return;
      }
      rt.step(payload.delta);
      return;
    }
    if (payload.type === "nav-board" && typeof payload.target === "string") {
      var matchedId = rt.resolveBoardTarget(payload.target);
      if (matchedId) {
        if (state.view === "demo" || state.view === "deck") {
          rt.handleNavBoardInMode(matchedId);
        } else if (state.view === "spatial") {
          rt.handleSpatialNavBoard(matchedId);
        } else {
          rt.selectBoard(matchedId, true);
        }
      }
      return;
    }
    if (payload.type === "size" && typeof payload.height === "number" && isFinite(payload.height) && payload.height > 0) {
      var boardId = sourceFrame.getAttribute("data-board-id");
      if (!boardId) return;
      if (rt.handleMeasuredHeight(boardId, payload.height)) {
        layoutSpatialNode(boardId);
      }
    }
  });

  function syncMobileModes() {
    var view = document.body.getAttribute("data-view") || state.view;
    var btns = document.querySelectorAll(".m-mode-btn");
    for (var i = 0; i < btns.length; i += 1) {
      var btn = btns[i];
      var goto = btn.getAttribute("data-goto");
      var active = (goto === "overview" && view === "overview")
        || (goto === "deck" && view === "deck")
        || (goto === "single" && view === "board")
        || (goto === "spatial" && view === "spatial")
        || (btn.hasAttribute("data-mobile-demo") && view === "demo");
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-selected", active ? "true" : "false");
    }
  }
  var mobileDemoBtn = document.querySelector("[data-mobile-demo]");
  if (mobileDemoBtn) {
    mobileDemoBtn.addEventListener("click", function () {
      rt.selectDemo(state.boardId || null, true);
    });
  }
  if (typeof MutationObserver === "function" && document.body) {
    new MutationObserver(syncMobileModes).observe(document.body, { attributes: true, attributeFilter: ["data-view"] });
  }

  rt.bindKeyHandler(handleKey);
  rt.bootInitialRoute();
  syncMobileModes();
})();`;

/** Tiny zero-duplication offline entry (`demo.html`) that launches `index.html?mode=demo` immediately. */
export function renderDemoRedirectDocument(title: string, options?: DesignShareRenderOptions): string {
  const lang: ShareHtmlLang = options?.lang === "en" ? "en" : "zh-CN";
  const suffix = lang === "en" ? " · Interactive Demo" : " · 交互演示"; // i18n-ignore
  const entering = lang === "en" ? "Opening interactive demo…" : "正在进入交互演示…"; // i18n-ignore
  return `<!doctype html>
<html lang="${lang}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="refresh" content="0;url=./index.html?mode=demo">
<title>${escapeHtml(title)}${suffix}</title>
<script>location.replace("./index.html?mode=demo" + (location.hash || ""));</script>
</head>
<body style="margin:0;background:#0f172a;color:#e2e8f0;font:14px/1.6 system-ui,sans-serif;display:grid;place-items:center;min-height:100vh">
<a href="./index.html?mode=demo" style="color:#93c5fd">${entering}</a>
</body>
</html>
`;
}

export function renderDesignShareDocument(snapshot: ExportSnapshot, design: ReportDesign, options?: DesignShareRenderOptions): string {
  const {
    lang,
    L,
    reportKindLabels,
    groups,
    allBoards,
    noteTitles,
    status,
    versionMeta,
    title,
    commentsCount,
    resolvedCommentsCount,
    pendingCommentsCount,
    firstBoard,
    firstSrc,
    firstIsImage,
    shareData,
  } = buildSharePayload(snapshot, design, options);

  const nav = renderNavGroup(groups, design, L, reportKindLabels);
  const safeRuntimeSource = SHARE_RUNTIME_SOURCE.replace(/<\/script/gi, "<\\/script");
  const versionPillHtml = versionMeta.versionLabel
    ? `<span class="share-ver-pill mono${versionMeta.duplicatedInStatus ? " share-ver-mobile-only" : ""}" data-version-badge${versionMeta.isPrimary ? ' data-primary-version="true"' : ""} title="${escapeHtml(versionMeta.versionLabel)}">${escapeHtml(versionMeta.versionLabel)}</span>`
    : "";
  const branchPillHtml = versionMeta.branch
    ? `<span class="share-branch-pill mono" data-branch-badge title="${escapeHtml(versionMeta.branch)}"><svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="6" x2="6" y1="3" y2="15"/><circle cx="18" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M18 9a9 9 0 0 1-9 9"/></svg><span>${escapeHtml(versionMeta.branch)}</span></span>`
    : "";
  const versionMetaCss = `.share-ver-pill,.share-branch-pill{display:inline-flex;align-items:center;gap:4px;height:20px;padding:0 7px;border-radius:var(--t-r-pill);font-size:var(--t-fs-caption);font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;flex-shrink:0;line-height:1;}
.share-ver-pill{background:var(--t-bg-subtle);color:var(--t-text-primary);border:1px solid var(--t-border-subtle);max-width:108px;}
.share-branch-pill{background:var(--t-accent-soft);color:var(--t-accent);border:1px solid color-mix(in srgb,var(--t-accent) 26%,transparent);max-width:120px;}
.share-branch-pill svg{flex-shrink:0;}
.share-branch-pill span{min-width:0;overflow:hidden;text-overflow:ellipsis;}
.share-ver-mobile-only{display:none;}
@media (max-width:899px){.share-ver-mobile-only{display:inline-flex;}.share-ver-pill{flex-shrink:1;max-width:68px;padding:0 6px;}.share-branch-pill{flex-shrink:1;max-width:78px;padding:0 6px;}}
html.kw-embed .embed-crumb .share-ver-mobile-only{display:none;}`;

  return `<!doctype html>
<html lang="${lang}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="color-scheme" content="light">
<meta name="theme-color" content="#ffffff">
<script>(function(){try{if(window.self!==window.top)document.documentElement.classList.add("kw-embed");}catch(e){document.documentElement.classList.add("kw-embed");}try{if(window.localStorage&&window.localStorage.getItem("dc-share-theme")==="dark"){document.documentElement.setAttribute("data-theme","dark");var m=document.querySelector('meta[name="color-scheme"]');if(m)m.setAttribute("content","dark");var tc=document.querySelector('meta[name="theme-color"]');if(tc)tc.setAttribute("content","#0f1117");}}catch(e){}})();</script>
<title>${escapeHtml(snapshot.title)}</title>
<style>
${PRECISION_TOKENS_CSS}
${SHARE_PAGE_CSS}
${versionMetaCss}
</style>
</head>
<body data-view="deck">
<header class="topbar">
  <div class="top-left">
    <a id="hub-back" class="btn-sec standalone-only" href="../../" hidden>
      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m15 18-6-6 6-6"/></svg>
      <span data-i18n="hubBack">${L.hubBack}</span>
    </a>
    <button type="button" id="nav-toggle" class="icon-btn hide-mobile" data-i18n-aria="navToggleLabel" data-i18n-title="navToggleLabel" aria-label="${L.navToggleLabel}" title="${L.navToggleLabel}">
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect width="18" height="18" x="3" y="3" rx="2"/><path d="M9 3v18"/></svg>
    </button>
    <div class="title-wrap standalone-only">
      <h1 id="share-title">${escapeHtml(title)}</h1>
      <span id="status-badge" class="badge ${status.tone}" data-status-badge>${escapeHtml(status.label)}</span>${versionPillHtml}${branchPillHtml}
    </div>
    <div class="embed-only embed-crumb">
      <span class="embed-crumb-seq mono" id="embed-seq">${allBoards.length ? `01/${String(allBoards.length).padStart(2, "0")}` : "00"}</span>
      <span class="embed-crumb-text" id="embed-label">${escapeHtml(firstBoard ? stripLeadingNumber(firstBoard.title) : L.navOverview)}</span>
      <span class="badge ${status.tone}" data-status-badge>${escapeHtml(status.label)}</span>${versionPillHtml}${branchPillHtml}
    </div>
  </div>

  <div class="top-right">
    <div class="segmented top-modes hide-mobile" role="tablist" data-i18n-aria="viewModeLabel" aria-label="${L.viewModeLabel}">
      <button type="button" class="seg-btn" id="mode-overview" role="tab" data-goto="overview" data-i18n="modeOverview" data-i18n-title="modeOverview" data-i18n-title-suffix=" (1)" title="${L.modeOverview} (1)">${L.modeOverview}</button>
      ${allBoards.length ? `<button type="button" class="seg-btn active" id="mode-deck" role="tab" data-goto="deck" data-i18n="modeDeck" data-i18n-title="modeDeck" data-i18n-title-suffix=" (2)" title="${L.modeDeck} (2)">${L.modeDeck}</button><button type="button" class="seg-btn" id="mode-single" role="tab" data-goto="single" data-i18n="modeSingle" data-i18n-title="modeSingle" data-i18n-title-suffix=" (3)" title="${L.modeSingle} (3)">${L.modeSingle}</button><button type="button" class="seg-btn" id="mode-demo" role="tab" data-goto="demo" data-i18n="modeDemo" data-i18n-title="modeDemo" data-i18n-title-suffix=" (4)" title="${L.modeDemo} (4)">${L.modeDemo}</button><button type="button" class="seg-btn" id="mode-spatial" role="tab" data-goto="spatial" data-i18n="modeSpatial" data-i18n-title="modeSpatial" data-i18n-title-suffix=" (5)" title="${L.modeSpatial} (5)">${L.modeSpatial}</button>` : ""}
    </div>
    ${allBoards.length ? `<div id="zoom-controls" class="segmented hide-mobile" role="group" data-i18n-aria="zoomModeLabel" aria-label="${L.zoomModeLabel}">
      <button type="button" class="seg-btn active" id="zoom-fit" data-zoom="fit" data-i18n="zoomFit" data-i18n-title="zoomFit" data-i18n-title-suffix=" (f)" title="${L.zoomFit} (f)">${L.zoomFit}</button>
      <button type="button" class="seg-btn" id="zoom-actual" data-zoom="actual" data-i18n="zoomActual" data-i18n-title="zoomActual" data-i18n-title-suffix=" (f)" title="${L.zoomActual} (f)">${L.zoomActual}</button>
    </div>` : ""}
    <button type="button" class="btn-sec" id="comments-toggle" data-i18n-title="comments" data-i18n-title-suffix=" (c)" title="${L.comments} (c)"${commentsCount ? "" : " hidden"}><span class="live-dot-inline" id="comments-live-dot" hidden aria-hidden="true"></span><span data-i18n="comments">${L.comments}</span> <span class="mono" id="comments-count-badge">${commentsCount}</span></button>
    <button type="button" class="icon-btn hide-mobile" id="palette-toggle" data-i18n-title="paletteOpen" data-i18n-aria="paletteOpen" title="${L.paletteOpen}" aria-label="${L.paletteOpen}">
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m21 21-4.3-4.3"/></svg>
    </button>
    <button type="button" class="icon-btn" id="theme-toggle" aria-pressed="false" data-i18n-title="themeToggle" data-i18n-aria="themeToggle" title="${L.themeToggle}" aria-label="${L.themeToggle}">
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/></svg>
    </button>
    <button type="button" class="icon-btn hide-mobile mono" id="shortcuts-toggle" data-i18n-title="shortcutsTitle" data-i18n-aria="shortcutsTitle" title="${L.shortcutsTitle} (?)" aria-label="${L.shortcutsTitle}">?</button>
    <button type="button" class="btn-sec" id="lang-toggle" title="${L.langSwitchTitle}" aria-label="${L.langSwitchTitle}">${L.langSwitch}</button>
  </div>
</header>

<aside class="sidebar" id="sidebar">
  <div class="nav-filter-wrap"><input id="sidebar-filter" class="nav-filter-input" type="search" data-i18n-placeholder="navFilterPlaceholder" data-i18n-aria="navFilterPlaceholder" placeholder="${L.navFilterPlaceholder}" aria-label="${L.navFilterPlaceholder}"></div>
  <nav data-i18n-aria="directoryLabel" aria-label="${L.directoryLabel}">${nav}</nav>
</aside>

<main class="main" id="main">
  <section class="view" id="view-deck" data-view="deck">
    <div class="deck-wrap" id="deck-wrap">${renderDeckHtml(design, groups, L)}</div>
    <button type="button" class="deck-top-btn" id="deck-top-btn" hidden>
      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m18 15-6-6-6 6"/></svg>
      <span data-i18n="deckBackTop">${L.deckBackTop}</span>
    </button>
  </section>

  <section class="view" id="view-overview" data-view="overview">
    <div class="overview-wrap">${renderOverviewHtml(design, groups, L, lang, reportKindLabels, noteTitles)}</div>
  </section>

  <section class="view" id="view-board" data-view="board">
    <div class="board-bar">
      <div class="board-meta"><span id="board-title"></span><span id="board-note"></span></div>
      <div class="board-nav">
        <button type="button" class="nav-step-btn" id="prev-board" data-i18n="prevPage" data-i18n-prefix="‹ " data-i18n-aria="prevPage" aria-label="${L.prevPage}">‹ ${L.prevPage}</button>
        <span id="board-pos" class="mono"></span>
        <button type="button" class="nav-step-btn" id="next-board" data-i18n="nextPage" data-i18n-suffix=" ›" data-i18n-aria="nextPage" aria-label="${L.nextPage}">${L.nextPage} ›</button>
        <button type="button" id="board-lightbox-btn" data-i18n-title="lightboxOpen" data-i18n-aria="lightboxOpen" title="${L.lightboxOpen}" aria-label="${L.lightboxOpen}">
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m21 21-4.3-4.3"/><path d="M11 8v6"/><path d="M8 11h6"/></svg>
        </button>
        <a id="open-board" target="_blank" rel="noopener" data-i18n="openFullPage" data-i18n-suffix=" ↗" data-i18n-title="openNewWindow" title="${L.openNewWindow}">${L.openFullPage} ↗</a>
      </div>
    </div>
    <div class="canvas-scroll" id="canvas-scroll">
      <div class="stage-wrap" id="stage-wrap">
        <div id="frame-scale">
          <iframe id="stage-frame" data-i18n-title="stagePreview" title="${L.stagePreview}" sandbox="allow-scripts" loading="lazy"${firstIsImage ? " hidden" : firstBoard ? ` src="${escapeHtml(firstSrc)}" data-board-id="${escapeHtml(firstBoard.id)}"` : ""}></iframe>
          <img id="stage-image" alt="${firstBoard ? escapeHtml(firstBoard.title) : ""}"${firstIsImage && firstBoard ? ` src="${escapeHtml(firstSrc)}" data-board-id="${escapeHtml(firstBoard.id)}"` : " hidden"}>
        </div>
      </div>
    </div>
    <div class="mobile-board-tools" id="mobile-board-tools">
      <button type="button" class="demo-btn" id="m-zoom-out" data-i18n-aria="lightboxZoomOut" aria-label="${L.lightboxZoomOut}">−</button>
      <button type="button" class="demo-btn mono" id="m-zoom-reset" data-i18n-aria="lightboxReset" aria-label="${L.lightboxReset}">${L.zoomFit}</button>
      <button type="button" class="demo-btn" id="m-zoom-in" data-i18n-aria="lightboxZoomIn" aria-label="${L.lightboxZoomIn}">+</button>
      <button type="button" class="demo-btn" id="m-board-lightbox" data-i18n-aria="lightboxOpen" aria-label="${L.lightboxOpen}">
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m21 21-4.3-4.3"/><path d="M11 8v6"/><path d="M8 11h6"/></svg>
      </button>
    </div>
  </section>

  <section class="view" id="view-report" data-view="report">
    <div class="report-wrap" id="report-body"></div>
  </section>

  <section class="view" id="view-demo" data-view="demo">
    <div class="demo-stage" id="demo-stage">
      <div class="demo-frame-wrap">
        <iframe id="demo-frame" data-i18n-title="modeDemo" title="${L.modeDemo}" sandbox="allow-scripts"></iframe>
        <img id="demo-image" alt="" hidden>
      </div>
    </div>
    <div class="demo-capsule-wrap">
      <button type="button" class="demo-capsule demo-btn" id="demo-expand" data-i18n="demoExpand" hidden>${L.demoExpand}</button>
      <div class="demo-capsule" id="demo-capsule">
        <button type="button" class="demo-btn" id="demo-back" data-i18n-aria="prevPage" aria-label="${L.prevPage}" disabled>‹</button>
        <button type="button" class="demo-btn" id="demo-fwd" data-i18n-aria="nextPage" aria-label="${L.nextPage}" disabled>›</button>
        <select class="demo-select" id="demo-picker" data-i18n-aria="directory" aria-label="${L.directory}"></select>
        <div class="capsule-secondary" id="demo-secondary">
          <span class="demo-sep"></span>
          <button type="button" class="demo-btn active" id="demo-vp-desk" data-i18n="demoDesktop">${L.demoDesktop}</button>
          <button type="button" class="demo-btn" id="demo-vp-mob" data-i18n="demoMobile">${L.demoMobile}</button>
          <span class="demo-sep"></span>
          <button type="button" class="demo-btn active" data-demo-speed="1">1×</button>
          <button type="button" class="demo-btn" data-demo-speed="0.25">0.25×</button>
          <button type="button" class="demo-btn" data-demo-speed="0.1">0.1×</button>
          <button type="button" class="demo-btn" id="demo-reduced" data-i18n="demoReduced">${L.demoReduced}</button>
          <span class="demo-sep"></span>
          <button type="button" class="demo-btn" data-ink-toggle="laser" data-i18n="inkLaser">${L.inkLaser}</button>
          <button type="button" class="demo-btn" data-ink-toggle="pen" data-i18n="inkPen">${L.inkPen}</button>
          <button type="button" class="demo-btn" data-ink-clear data-i18n="inkClear" hidden>${L.inkClear}</button>
          <span class="demo-sep"></span>
          <button type="button" class="demo-btn" id="demo-reset" data-i18n="demoReset">${L.demoReset}</button>
          <button type="button" class="demo-btn" id="demo-copy" data-i18n="demoCopy">${L.demoCopy}</button>
          <button type="button" class="demo-btn" id="demo-collapse" title="▾">▾</button>
        </div>
        <button type="button" class="demo-btn" id="demo-replay" data-i18n="demoReplay">${L.demoReplay}</button>
        <button type="button" class="demo-btn capsule-more-btn" id="demo-more-btn" aria-expanded="false" data-i18n-title="moreControls" data-i18n-aria="moreControls" title="${L.moreControls}" aria-label="${L.moreControls}">⋯</button>
        <button type="button" class="demo-btn" id="demo-exit" data-i18n="demoExit">${L.demoExit}</button>
      </div>
    </div>
  </section>

  <section class="view" id="view-spatial" data-view="spatial">
    <div class="spatial-stage" id="spatial-stage">
      <div class="spatial-world" id="spatial-world">
        <svg class="spatial-edges" id="spatial-edges"></svg>
      </div>
    </div>
    <div class="spatial-bar-wrap">
      <div class="demo-capsule" id="spatial-bar"></div>
    </div>
  </section>
  <div class="ink-overlay" id="ink-overlay"></div>
</main>

<aside class="comments-drawer" id="comments-drawer" hidden>
  <div class="drawer-head">
    <div class="drawer-head-left">
      <span><span data-i18n="comments">${L.comments}</span> <span class="mono muted-inline" id="comments-drawer-count">${commentsCount}</span></span>
      <span class="live-review-pill" id="live-review-status" hidden><span class="live-review-dot" aria-hidden="true"></span><span id="live-review-status-text" data-i18n="liveReviewBadge">${L.liveReviewBadge}</span></span>
    </div>
    <button type="button" class="icon-btn" id="comments-close" data-i18n-aria="closeComments" aria-label="${L.closeComments}">×</button>
  </div>
  <div class="live-review-composer" id="live-review-composer" hidden>
    <div class="live-review-row">
      <select id="live-review-board" class="live-review-select" data-i18n-aria="liveReviewArtboardLabel" aria-label="${L.liveReviewArtboardLabel}">
        ${allBoards.map((b, i) => `<option value="${escapeHtml(b.id)}">${String(i + 1).padStart(2, "0")} · ${escapeHtml(stripLeadingNumber(b.title))}</option>`).join("")}
      </select>
      <input id="live-review-author" class="live-review-input" type="text" maxlength="48" data-i18n-placeholder="liveReviewAuthorPlaceholder" data-i18n-aria="liveReviewAuthorPlaceholder" placeholder="${L.liveReviewAuthorPlaceholder}" aria-label="${L.liveReviewAuthorPlaceholder}">
    </div>
    <textarea id="live-review-body" class="live-review-textarea" rows="3" maxlength="2000" data-i18n-placeholder="liveReviewBodyPlaceholder" data-i18n-aria="liveReviewBodyPlaceholder" placeholder="${L.liveReviewBodyPlaceholder}" aria-label="${L.liveReviewBodyPlaceholder}"></textarea>
    <div class="live-review-actions">
      <span class="live-review-feedback" id="live-review-feedback" role="status" aria-live="polite"></span>
      <button type="button" class="live-review-submit" id="live-review-submit" data-i18n="liveReviewSubmit">${L.liveReviewSubmit}</button>
    </div>
  </div>
  <div class="comments-filter" role="group">
    <button type="button" class="comments-filter-btn active" data-comment-filter="all" aria-pressed="true"><span data-i18n="commentsAll">${L.commentsAll}</span> <span class="mono" id="comments-count-all">${commentsCount}</span></button>
    <button type="button" class="comments-filter-btn" data-comment-filter="pending" aria-pressed="false"><span data-i18n="commentPending">${L.commentPending}</span> <span class="mono" id="comments-count-pending">${pendingCommentsCount}</span></button>
    <button type="button" class="comments-filter-btn" data-comment-filter="resolved" aria-pressed="false"><span data-i18n="commentResolved">${L.commentResolved}</span> <span class="mono" id="comments-count-resolved">${resolvedCommentsCount}</span></button>
  </div>
  <div class="drawer-body" id="comments-list">${renderCommentsHtml(design, L)}</div>
</aside>

<div class="mobile-drawer" id="mobile-drawer" hidden>
  <div class="mobile-drawer-head"><span data-i18n="directory">${L.directory}</span><button type="button" class="icon-btn" id="mobile-drawer-close" data-i18n-aria="closeDirectory" aria-label="${L.closeDirectory}">×</button></div>
  <div class="nav-filter-wrap"><input id="mobile-filter" class="nav-filter-input" type="search" data-i18n-placeholder="navFilterPlaceholder" data-i18n-aria="navFilterPlaceholder" placeholder="${L.navFilterPlaceholder}" aria-label="${L.navFilterPlaceholder}"></div>
  <nav data-i18n-aria="directoryLabel" aria-label="${L.directoryLabel}">${nav}</nav>
</div>

<footer class="mobile-bar">
  <div class="mobile-bar-pager">
    <button type="button" id="m-prev" data-i18n-aria="prevPage" aria-label="${L.prevPage}"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m15 18-6-6 6-6"/></svg><span data-i18n="prevPage">${L.prevPage}</span></button>
    <button type="button" id="m-dir">${L.dirDown}</button>
    <button type="button" id="m-next" data-i18n-aria="nextPage" aria-label="${L.nextPage}"><span data-i18n="nextPage">${L.nextPage}</span><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 18 6-6-6-6"/></svg></button>
  </div>
  <nav class="mobile-bar-nav" role="tablist" data-i18n-aria="viewModeLabel" aria-label="${L.viewModeLabel}">
    <button type="button" class="m-mode-btn" role="tab" data-goto="overview" data-i18n="modeOverview">${L.modeOverview}</button>
    ${allBoards.length ? `<button type="button" class="m-mode-btn active" role="tab" data-goto="deck" data-i18n="modeDeck">${L.modeDeck}</button><button type="button" class="m-mode-btn" role="tab" data-goto="single" data-i18n="modeSingle">${L.modeSingle}</button><button type="button" class="m-mode-btn" role="tab" data-mobile-demo data-i18n="modeDemo">${L.modeDemo}</button><button type="button" class="m-mode-btn" role="tab" data-goto="spatial" data-i18n="modeSpatial">${L.modeSpatial}</button>` : ""}
  </nav>
</footer>

<script>window.__SHARE__ = ${safeJsonForScript(shareData)};</script>
<script>${safeRuntimeSource}</script>
<script>
${SHARE_BOOTSTRAP_GLUE}
</script>
</body>
</html>
`;
}
