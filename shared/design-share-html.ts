import type { ExportSnapshot, ReportArtboard, ReportDesign, ReportStage } from "./report";
import { escapeHtml, safeJsonForScript } from "./html-utils";

/**
 * The single-design share workbench: a read-only, offline, self-contained page with the same information
 * architecture as the design panel — overview, chapter directory, real interactive artboards, attached reports
 * and comments. Inline CSS/JS only; no remote font, script or image.
 */

const REPORT_KIND_LABEL: Record<string, string> = { research: "调研", review: "评审", verify: "验证", note: "备注" }; // i18n-ignore

const DESIGN_SHARE_FRAME_MARKER = "/*design-share-frame/1*/";

/**
 * Lightweight inline script injected into copied HTML artboards inside an export bundle so the sandboxed
 * viewer (`sandbox="allow-scripts"`, opaque origin) can size each artboard to its real document height
 * without truncating tall pages or triggering `100vh` resize loops. No-ops when opened directly in a tab.
 */
export const DESIGN_SHARE_FRAME_SCRIPT = [
  DESIGN_SHARE_FRAME_MARKER,
  "(function(){if(!window.parent||window.parent===window)return;",
  "var M='design-share/1',last=-1,timer=0;",
  "function measure(){",
  "var b=document.body,d=document.documentElement;if(!b)return 0;",
  "var bottom=0,ch=b.children;",
  "for(var i=0;i<ch.length;i+=1){",
  "var el=ch[i];if(!el||el.tagName==='SCRIPT'||el.tagName==='STYLE')continue;",
  "var cs=getComputedStyle(el);if(cs.display==='none'||cs.position==='fixed')continue;",
  "var r=el.getBoundingClientRect(),mb=parseFloat(cs.marginBottom)||0;",
  "var end=r.bottom+window.scrollY+mb;if(end>bottom)bottom=end;",
  "}",
  "var bs=getComputedStyle(b),pb=parseFloat(bs.paddingBottom)||0;",
  "var extra=(parseFloat(bs.paddingTop)||0)+pb+(parseFloat(bs.borderTopWidth)||0)+(parseFloat(bs.borderBottomWidth)||0);",
  "var contentH=bottom>0?Math.ceil(bottom+pb):0;",
  "var bh=b.scrollHeight,dh=d?d.scrollHeight:0;",
  "if(contentH>0&&bh<=window.innerHeight+extra+4&&dh<=window.innerHeight+extra+4)return contentH;",
  "return Math.ceil(Math.max(contentH,bh,dh));",
  "}",
  "function send(){if(timer){clearTimeout(timer);timer=0;}var h=measure();if(!h||Math.abs(h-last)<2)return;last=h;try{window.parent.postMessage({mark:M,type:'size',height:h},'*');}catch(e){}}",
  "function schedule(){if(!timer)timer=setTimeout(send,16);}",
  "if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',send);else send();",
  "window.addEventListener('load',function(){send();setTimeout(send,120);});window.addEventListener('resize',schedule);",
  "if(document.fonts&&document.fonts.ready)document.fonts.ready.then(schedule).catch(function(){});",
  "if(typeof ResizeObserver==='function'){var ro=new ResizeObserver(schedule);if(document.documentElement)ro.observe(document.documentElement);if(document.body)ro.observe(document.body);}",
  "if(typeof MutationObserver==='function'){var mo=new MutationObserver(schedule);mo.observe(document.documentElement||document,{childList:true,subtree:true,attributes:true,characterData:true});}",
  "window.addEventListener('message',function(ev){if(ev.data&&ev.data.mark===M&&ev.data.type==='ping'){last=-1;send();}});",
  "document.addEventListener('keydown',function(ev){if(ev.key!=='ArrowLeft'&&ev.key!=='ArrowRight')return;var tag=(ev.target&&ev.target.tagName)||'';if(tag==='INPUT'||tag==='TEXTAREA'||tag==='SELECT')return;try{window.parent.postMessage({mark:M,type:'nav',delta:ev.key==='ArrowRight'?1:-1},'*');}catch(e){}});",
  "})();",
].join("");

/** Injects the read-only auto-height script into an exported copy of an artboard HTML file (idempotent). */
export function injectDesignShareFrameScript(html: string): string {
  if (html.includes(DESIGN_SHARE_FRAME_MARKER)) return html;
  const snippet = `<script>${DESIGN_SHARE_FRAME_SCRIPT}</script>`;
  const closingBody = /<\/body>/i;
  if (closingBody.test(html)) return html.replace(closingBody, `${snippet}</body>`);
  const closingHtml = /<\/html>/i;
  if (closingHtml.test(html)) return html.replace(closingHtml, `${snippet}</html>`);
  return `${html}${snippet}`;
}

// Labels inside the offline share page are report data, always in Chinese regardless of plugin language.
const L = {
  stageFallback: "画板", // i18n-ignore
  stageDefault: "章节", // i18n-ignore
  approved: "已确认", // i18n-ignore
  pending: "待确认", // i18n-ignore
  revising: "修订中", // i18n-ignore
  draft: "草稿", // i18n-ignore
  navEmpty: "本章暂无画板", // i18n-ignore
  attachedReports: "内附报告", // i18n-ignore
  navOverview: "00 总览与决策", // i18n-ignore
  navDeck: "演讲模式（逐页连播）", // i18n-ignore
  modeDeck: "演讲模式", // i18n-ignore
  modeSingle: "单页模式", // i18n-ignore
  deckHint: "从上到下连贯浏览 · ← / → 切页 · 可直接点击原型交互", // i18n-ignore
  deckCountPrefix: "共 ", // i18n-ignore
  deckCountSuffix: " 页画板", // i18n-ignore
  deckOpenSingle: "单页查看", // i18n-ignore
  deckCopyLink: "复制定位", // i18n-ignore
  deckCopied: "已复制", // i18n-ignore
  deckBackTop: "↑ 顶部", // i18n-ignore
  hubBack: "‹ 分享中心", // i18n-ignore
  deckViewOverview: "查看总览与决策", // i18n-ignore
  deckDirUp: "演讲 · 目录 ▴", // i18n-ignore
  overviewGoal: "设计目标", // i18n-ignore
  overviewSummary: "概要", // i18n-ignore
  overviewAudience: "目标用户", // i18n-ignore
  overviewGoalSummary: "目标与概要", // i18n-ignore
  scope: "范围", // i18n-ignore
  outOfScope: "不包含", // i18n-ignore
  recommended: "推荐", // i18n-ignore
  adopted: "已采纳", // i18n-ignore
  decided: "已拍板", // i18n-ignore
  pendingDecision: "待拍板", // i18n-ignore
  chosenPrefix: "已选：", // i18n-ignore
  conclusion: "结论", // i18n-ignore
  decisions: "决策", // i18n-ignore
  chapters: "章节", // i18n-ignore
  boardUnit: "个画板", // i18n-ignore
  emptyOverview: "暂无总览内容", // i18n-ignore
  noComments: "暂无批注", // i18n-ignore
  commentResolved: "已解决", // i18n-ignore
  commentSent: "已发送", // i18n-ignore
  commentPending: "待处理", // i18n-ignore
  resolutionResult: "处理结果", // i18n-ignore
  navToggleLabel: "收起或展开目录", // i18n-ignore
  directory: "目录", // i18n-ignore
  zoomFit: "适应屏幕", // i18n-ignore
  zoomActual: "1:1 尺寸", // i18n-ignore
  openNewWindow: "新窗口打开", // i18n-ignore
  openFullPage: "全屏原页", // i18n-ignore
  comments: "批注", // i18n-ignore
  directoryLabel: "章节目录", // i18n-ignore
  prevPage: "‹ 上一页", // i18n-ignore
  nextPage: "下一页 ›", // i18n-ignore
  stagePreview: "画板预览", // i18n-ignore
  closeComments: "关闭批注", // i18n-ignore
  closeDirectory: "关闭目录", // i18n-ignore
  dirDown: "目录 ▾", // i18n-ignore
  dirUpSuffix: " 目录 ▴", // i18n-ignore
  reportDirUp: "报告 · 目录 ▴", // i18n-ignore
  overviewDirUp: "总览 · 目录 ▴", // i18n-ignore
  verdictPass: "通过", // i18n-ignore
  verdictNotes: "通过但有备注", // i18n-ignore
  verdictBlocked: "阻塞", // i18n-ignore
  baselinePrefix: "基线 ", // i18n-ignore
  pairsTitle: "画板对照", // i18n-ignore
  checklistTitle: "检查清单", // i18n-ignore
};

interface StageGroup {
  stage: ReportStage;
  artboards: ReportArtboard[];
}

function normalizeGroups(design: ReportDesign): StageGroup[] {
  const artboards = design.artboards.filter(artboard => isSafeArtboard(artboard, design));
  let stages = [...(design.stages ?? [])].sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  if (!stages.length) {
    const titles: string[] = [];
    for (const artboard of artboards) {
      const title = artboard.group?.trim() || L.stageFallback;
      if (!titles.includes(title)) titles.push(title);
    }
    stages = (titles.length ? titles : [L.stageFallback]).map((title, index) => ({ id: `stage-${index + 1}`, title, order: index }));
  }
  const groups = stages.map(stage => ({ stage, artboards: [] as ReportArtboard[] }));
  for (const artboard of artboards) {
    const byId = artboard.stageId ? groups.find(group => group.stage.id === artboard.stageId) : undefined;
    const byTitle = artboard.group ? groups.find(group => group.stage.title === artboard.group) : undefined;
    const group = byId ?? byTitle ?? groups[0];
    if (group) group.artboards.push(artboard);
  }
  return groups;
}

function isSafeArtboard(artboard: ReportArtboard, design: ReportDesign): boolean {
  const rel = artboard.relPath ?? (design.exportPath ? `${design.exportPath}/${artboard.file}` : "");
  return rel.length > 0 && !rel.startsWith("/") && !rel.includes("\\") && !rel.includes("..") && !rel.includes("\0");
}

function encodeRelPath(relPath: string): string {
  return relPath.split("/").map(segment => encodeURIComponent(segment)).join("/");
}

function artboardSrc(artboard: ReportArtboard, design: ReportDesign): string {
  const rel = artboard.relPath ?? `${design.exportPath ?? ""}/${artboard.file}`;
  return `./${encodeRelPath(rel)}`;
}

function statusOf(design: ReportDesign): { label: string; tone: "success" | "warning" | "info" | "neutral" } {
  const state = design.workflow?.state;
  if (state === "approved") {
    const version = design.workflow?.activeBaseline ?? design.workflow?.workingVersion ?? "";
    return { label: version ? `${L.approved} ${version}` : L.approved, tone: "success" };
  }
  if (state === "in_review") return { label: L.pending, tone: "warning" };
  if (state === "revising") return { label: L.revising, tone: "info" };
  return { label: L.draft, tone: "neutral" };
}

function renderNavGroup(groups: StageGroup[], design: ReportDesign): string {
  const stageMarkup = groups.map((group, index) => {
    const boards = group.artboards.length
      ? group.artboards.map(artboard => `<button type="button" class="nav-board" data-goto="board" data-id="${escapeHtml(artboard.id)}"><span class="nav-label">${escapeHtml(artboard.title)}</span></button>`).join("")
      : `<div class="nav-empty">${L.navEmpty}</div>`;
    const number = String(index + 1).padStart(2, "0");
    const title = group.stage.title.startsWith(number) || /^\d/.test(group.stage.title) ? group.stage.title : `${number} ${group.stage.title}`;
    return `<div class="nav-stage">
  <div class="nav-stage-title">${escapeHtml(title)}</div>
  ${group.stage.summary ? `<div class="nav-stage-summary">${escapeHtml(group.stage.summary)}</div>` : ""}
  ${boards}
</div>`;
  }).join("\n");
  const reports = design.reports?.length
    ? `<div class="nav-stage">
  <div class="nav-stage-title">${L.attachedReports}</div>
  ${design.reports.map(report => `<button type="button" class="nav-report" data-goto="report" data-id="${escapeHtml(report.id)}"><span class="nav-label">${escapeHtml(report.title)}</span><span class="nav-kind">${escapeHtml(REPORT_KIND_LABEL[report.kind] ?? report.kind)}</span></button>`).join("")}
</div>`
    : "";
  return `<button type="button" class="nav-overview" data-goto="overview"><span class="nav-label">${L.navOverview}</span></button>
<button type="button" class="nav-deck active" data-goto="deck"><span class="nav-label">${L.navDeck}</span></button>
${stageMarkup}
${reports}`;
}

function isNearDuplicateSubtitle(stageTitle: string, boardTitle: string): boolean {
  const a = stageTitle.replace(/^\d{2}[\s.、·:-]+/, "").trim();
  const b = boardTitle.replace(/^\d{2}[\s.、·:-]+/, "").trim();
  if (!a || !b) return true;
  if (a === b || a.includes(b) || b.includes(a)) return true;
  const prefix = Math.min(a.length, b.length, 6);
  return prefix >= 4 && a.slice(0, prefix) === b.slice(0, prefix);
}

function renderDeckHtml(design: ReportDesign, groups: StageGroup[]): string {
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
  const hero = `<header class="deck-hero">
  <div class="deck-hero-main">
    <div class="deck-hero-title-row"><h2>${escapeHtml(design.title || L.stageFallback)}</h2><span class="tag tag-success">${L.deckCountPrefix}${total}${L.deckCountSuffix}</span></div>
    ${summary ? `<p class="deck-hero-desc">${escapeHtml(summary)}</p>` : ""}
    <div class="deck-hero-hint">${L.deckHint}</div>
  </div>
  ${hasOverview ? `<button type="button" class="pill-btn" data-goto="overview">${L.deckViewOverview}</button>` : ""}
</header>`;
  if (!total) return `${hero}<div class="empty-state">${L.emptyOverview}</div>`;
  const frameLoading = total <= 12 ? "" : ' loading="lazy"';
  const cards = ordered.map(({ artboard, stageTitle }, index) => {
    const src = artboardSrc(artboard, design);
    const num = `${String(index + 1).padStart(2, "0")} / ${String(total).padStart(2, "0")}`;
    return `<article class="deck-card" id="deck-card-${escapeHtml(artboard.id)}" data-deck-board="${escapeHtml(artboard.id)}">
  <div class="deck-card-head">
    <span class="deck-num">${num}</span>
    <div class="deck-card-meta">
      <h3>${escapeHtml(artboard.title)}</h3>
      ${stageTitle ? `<div class="deck-card-sub">${escapeHtml(stageTitle)}</div>` : ""}
      ${artboard.note ? `<div class="deck-card-note">${escapeHtml(artboard.note)}</div>` : ""}
    </div>
    <div class="deck-card-actions">
      <button type="button" class="pill-btn" data-copy-board="${escapeHtml(artboard.id)}">${L.deckCopyLink}</button>
      <button type="button" class="pill-btn" data-single-board="${escapeHtml(artboard.id)}">${L.deckOpenSingle}</button>
      <a class="pill-btn" href="${escapeHtml(src)}" target="_blank" rel="noopener">${L.openNewWindow}</a>
    </div>
  </div>
  <div class="deck-stage-wrap" data-deck-wrap="${escapeHtml(artboard.id)}">
    <div class="deck-frame-scale" data-deck-scale="${escapeHtml(artboard.id)}">
      <iframe class="deck-frame" title="${escapeHtml(artboard.title)}" sandbox="allow-scripts"${frameLoading} src="${escapeHtml(src)}" data-board-id="${escapeHtml(artboard.id)}"></iframe>
    </div>
  </div>
</article>`;
  }).join("\n");
  return `${hero}\n${cards}`;
}

function renderOverviewHtml(design: ReportDesign, groups: StageGroup[]): string {
  const overview = design.overview;
  const summary = overview?.summary ?? overview?.goal ?? design.description ?? "";
  const goal = overview?.goal ?? "";
  const audience = overview?.audience ?? "";
  const inScope = overview?.inScope?.length ? overview.inScope : overview?.goals ?? [];
  const outOfScope = overview?.outOfScope?.length ? overview.outOfScope : overview?.nonGoals ?? [];
  const cards: string[] = [];

  if (goal || summary || audience) {
    const parts: string[] = [];
    if (goal) parts.push(`<div class="ov-block"><div class="ov-label">${L.overviewGoal}</div><p>${escapeHtml(goal)}</p></div>`);
    if (summary && summary !== goal) parts.push(`<div class="ov-block"><div class="ov-label">${L.overviewSummary}</div><p>${escapeHtml(summary)}</p></div>`);
    if (audience) parts.push(`<div class="ov-block"><div class="ov-label">${L.overviewAudience}</div><p>${escapeHtml(audience)}</p></div>`);
    cards.push(`<article class="card ov-wide"><h2>${L.overviewGoalSummary}</h2>${parts.join("")}</article>`);
  }
  if (inScope.length || outOfScope.length) {
    cards.push(`<div class="ov-grid">
  ${inScope.length ? `<article class="card"><h2>${L.scope}</h2><ul class="check-list">${inScope.map(item => `<li>${escapeHtml(item)}</li>`).join("")}</ul></article>` : ""}
  ${outOfScope.length ? `<article class="card"><h2>${L.outOfScope}</h2><ul class="check-list muted-list">${outOfScope.map(item => `<li>${escapeHtml(item)}</li>`).join("")}</ul></article>` : ""}
</div>`);
  }
  const decisions = design.workflow?.decisions ?? [];
  if (decisions.length) {
    const decisionCards = decisions.map(decision => {
      const resolved = decision.status === "resolved";
      const options = decision.options.map(option => {
        const chosen = resolved && decision.chosenOptionId === option.id;
        return `<div class="decision-option${chosen ? " chosen" : ""}">
  <div class="decision-option-head"><span class="option-dot">${chosen ? "✓" : ""}</span><span class="option-label">${escapeHtml(option.label)}</span>${option.recommended ? `<span class="tag">${L.recommended}</span>` : ""}${chosen ? `<span class="tag tag-success">${L.adopted}</span>` : ""}</div>
  ${option.description ? `<div class="option-desc">${escapeHtml(option.description)}</div>` : ""}
</div>`;
      }).join("");
      const chosenLabel = resolved && decision.chosenOptionId ? decision.options.find(option => option.id === decision.chosenOptionId)?.label : undefined;
      return `<article class="card decision-card">
  <div class="decision-head"><h3>${escapeHtml(decision.title)}</h3><span class="tag ${resolved ? "tag-success" : "tag-warning"}">${resolved ? L.decided : L.pendingDecision}</span></div>
  ${decision.context ? `<p class="muted">${escapeHtml(decision.context)}</p>` : ""}
  ${options ? `<div class="decision-options">${options}</div>` : ""}
  ${!decision.options.length && chosenLabel ? `<p class="chosen-line">${L.chosenPrefix}${escapeHtml(chosenLabel)}</p>` : ""}
  ${decision.resolutionNote ? `<div class="resolution-note"><span>${L.conclusion}</span>${escapeHtml(decision.resolutionNote)}</div>` : ""}
</article>`;
    }).join("\n");
    cards.push(`<section class="ov-section"><h2 class="section-title">${L.decisions} (${decisions.length})</h2><div class="decision-list">${decisionCards}</div></section>`);
  }
  if (groups.length) {
    const stageCards = groups.map((group, index) => {
      const number = String(index + 1).padStart(2, "0");
      const title = group.stage.title.startsWith(number) || /^\d/.test(group.stage.title) ? group.stage.title : `${number} ${group.stage.title}`;
      const boards = group.artboards.length
        ? group.artboards.map(artboard => `<button type="button" class="board-chip" data-goto="board" data-id="${escapeHtml(artboard.id)}">${escapeHtml(artboard.title)}</button>`).join("")
        : `<span class="muted">${L.navEmpty}</span>`;
      return `<article class="card stage-card">
  <div class="stage-card-head"><h3>${escapeHtml(title)}</h3><span class="muted">${group.artboards.length} ${L.boardUnit}</span></div>
  ${group.stage.summary ? `<p class="muted">${escapeHtml(group.stage.summary)}</p>` : ""}
  <div class="board-chips">${boards}</div>
</article>`;
    }).join("\n");
    cards.push(`<section class="ov-section"><h2 class="section-title">${L.chapters}</h2><div class="stage-list">${stageCards}</div></section>`);
  }
  if (design.reports?.length) {
    const reports = design.reports.map(report => `<button type="button" class="card report-card" data-goto="report" data-id="${escapeHtml(report.id)}">
  <div class="report-card-head"><h3>${escapeHtml(report.title)}</h3><span class="tag">${escapeHtml(REPORT_KIND_LABEL[report.kind] ?? report.kind)}</span></div>
  ${report.summary ? `<p class="muted">${escapeHtml(report.summary)}</p>` : ""}
</button>`).join("");
    cards.push(`<section class="ov-section"><h2 class="section-title">${L.attachedReports}</h2><div class="report-list">${reports}</div></section>`);
  }
  if (!cards.length) cards.push(`<div class="empty-state">${L.emptyOverview}</div>`);
  return cards.join("\n");
}

function renderCommentsHtml(design: ReportDesign): string {
  const comments = design.comments ?? [];
  if (!comments.length) return `<div class="empty-state">${L.noComments}</div>`;
  return comments.map(comment => {
    const artboard = design.artboards.find(item => item.id === comment.artboardId);
    const status = comment.status === "resolved" ? L.commentResolved : comment.status === "sent" ? L.commentSent : L.commentPending;
    return `<article class="comment-card">
  <div class="comment-head"><span class="comment-number">#${comment.number ?? "·"}</span><span class="tag ${comment.status === "resolved" ? "tag-success" : "tag-warning"}">${status}</span>${artboard ? `<button type="button" class="comment-board" data-goto="board" data-id="${escapeHtml(artboard.id)}">${escapeHtml(artboard.title)}</button>` : ""}</div>
  <p class="comment-body">${escapeHtml(comment.body)}</p>
  ${comment.resolution ? `<div class="resolution-note"><span>${L.resolutionResult}</span>${escapeHtml(comment.resolution)}</div>` : ""}
</article>`;
  }).join("\n");
}

export function renderDesignShareHtml(snapshot: ExportSnapshot, design: ReportDesign): string {
  const groups = normalizeGroups(design);
  const allBoards = groups.flatMap(group => group.artboards);
  const status = statusOf(design);
  const title = design.title || snapshot.title;
  const nav = renderNavGroup(groups, design);
  const commentsCount = design.comments?.length ?? 0;
  const firstBoard = allBoards[0];
  const firstSrc = firstBoard ? artboardSrc(firstBoard, design) : "";
  const shareData = {
    title,
    boards: allBoards.map(artboard => ({
      id: artboard.id,
      title: artboard.title,
      src: artboardSrc(artboard, design),
      width: artboard.width && artboard.width > 0 ? artboard.width : 1440,
      height: artboard.height && artboard.height > 0 ? artboard.height : undefined,
      note: artboard.note ?? "",
      kind: artboard.kind ?? "html",
    })),
    reports: (design.reports ?? []).map(report => ({
      id: report.id,
      title: report.title,
      kind: report.kind,
      format: report.format,
      content: report.content,
    })),
  };

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>${escapeHtml(snapshot.title)}</title>
<style>
:root { color-scheme: light dark; --bg:#f6f7f9; --surface:#ffffff; --ink:#1c2430; --muted:#647083; --line:#e4e7ec; --accent:#2f6f4e; --accent-soft:#eaf3ee; --accent-line:#b7d4c4; --warn:#b45309; --warn-soft:#fdf3e7; --info:#2563eb; --info-soft:#eaf1ff; --shadow:0 10px 30px rgba(16,24,40,.08); }
@media (prefers-color-scheme: dark) { :root { --bg:#11151c; --surface:#181e28; --ink:#e8edf4; --muted:#9aa7b8; --line:#2a3442; --accent:#7fb597; --accent-soft:#1c2b24; --accent-line:#355446; --warn:#f2b45c; --warn-soft:#32271a; --info:#8ab1ff; --info-soft:#1c2740; --shadow:0 10px 30px rgba(0,0,0,.35); } }
* { box-sizing: border-box; }
[hidden] { display: none !important; }
html, body { margin:0; padding:0; width:100%; height:100%; }
body { background:var(--bg); color:var(--ink); font:14px/1.6 system-ui, -apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif; display:grid; grid-template-columns:248px minmax(0,1fr); grid-template-rows:52px minmax(0,1fr); overflow:hidden; }
button { font:inherit; color:inherit; cursor:pointer; }
.topbar { grid-column:1 / -1; display:flex; align-items:center; gap:12px; padding:0 16px; background:var(--surface); border-bottom:1px solid var(--line); z-index:20; min-height:52px; }
.topbar .title-wrap { display:flex; align-items:center; gap:10px; min-width:0; flex:1; }
.topbar h1 { margin:0; font-size:15px; font-weight:650; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.badge { display:inline-flex; align-items:center; padding:2px 9px; border-radius:999px; font-size:12px; font-weight:600; white-space:nowrap; background:var(--surface); border:1px solid var(--line); color:var(--muted); }
.badge.success { background:var(--accent-soft); border-color:var(--accent-line); color:var(--accent); }
.badge.warning { background:var(--warn-soft); border-color:transparent; color:var(--warn); }
.badge.info { background:var(--info-soft); border-color:transparent; color:var(--info); }
.top-actions { display:flex; align-items:center; gap:6px; flex-shrink:0; }
.pill-btn { display:inline-flex; align-items:center; justify-content:center; gap:5px; min-height:32px; padding:0 10px; border-radius:8px; border:1px solid var(--line); background:var(--surface); font-size:13px; white-space:nowrap; }
.pill-btn:hover { background:var(--bg); }
.pill-btn.active { background:var(--accent-soft); border-color:var(--accent-line); color:var(--accent); font-weight:600; }
.pill-btn.ghost { border-color:transparent; background:transparent; }
.icon-btn { display:inline-flex; align-items:center; justify-content:center; width:34px; height:34px; border-radius:8px; border:1px solid var(--line); background:var(--surface); font-size:16px; }
a.pill-btn { text-decoration:none; color:inherit; }
.sidebar { grid-column:1; grid-row:2; overflow:auto; background:var(--surface); border-right:1px solid var(--line); padding:10px 8px 24px; }
.sidebar.collapsed { display:none; }
body.sidebar-collapsed { grid-template-columns:0 minmax(0,1fr); }
.nav-overview, .nav-deck, .nav-board, .nav-report { display:flex; width:100%; align-items:center; gap:8px; text-align:left; border:0; background:transparent; padding:8px 10px; border-radius:8px; font-size:13px; color:var(--ink); }
.nav-overview, .nav-deck { font-weight:600; margin-bottom:6px; border:1px solid var(--line); background:var(--bg); }
.nav-deck { margin-bottom:10px; }
.nav-board:hover, .nav-report:hover, .nav-overview:hover, .nav-deck:hover { background:var(--bg); }
.nav-overview.active, .nav-deck.active, .nav-board.active, .nav-report.active { background:var(--accent-soft); border-color:var(--accent-line); color:var(--accent); font-weight:600; }
.nav-label { flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.nav-kind { font-size:11px; color:var(--muted); }
.nav-stage { margin:12px 4px 0; }
.nav-stage-title { font-size:11px; font-weight:650; letter-spacing:.04em; color:var(--muted); padding:4px 6px; }
.nav-stage-summary { font-size:11px; color:var(--muted); padding:0 6px 4px; display:-webkit-box; -webkit-line-clamp:2; -webkit-box-orient:vertical; overflow:hidden; }
.nav-empty { font-size:12px; color:var(--muted); padding:4px 10px; }
.main { grid-column:2; grid-row:2; overflow:hidden; position:relative; min-width:0; }
.view { display:none; height:100%; overflow:auto; }
.view.active { display:block; }
#view-board.active { display:flex; flex-direction:column; overflow:hidden; }
.overview-wrap { max-width:1040px; margin:0 auto; padding:26px 28px 48px; display:flex; flex-direction:column; gap:14px; }
.card { background:var(--surface); border:1px solid var(--line); border-radius:12px; padding:16px 18px; }
.card h2 { margin:0 0 10px; font-size:15px; }
.card h3 { margin:0; font-size:14px; }
.muted { color:var(--muted); font-size:12.5px; margin:6px 0 0; }
.ov-label { font-size:11px; font-weight:650; letter-spacing:.04em; color:var(--muted); margin-bottom:2px; }
.ov-block p { margin:0 0 8px; white-space:pre-wrap; }
.ov-block:last-child p { margin-bottom:0; }
.ov-grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(260px,1fr)); gap:14px; }
.check-list { margin:0; padding-left:18px; }
.check-list li { margin:4px 0; }
.muted-list li { color:var(--muted); }
.section-title { font-size:15px; margin:8px 2px 10px; }
.decision-list, .stage-list, .report-list { display:flex; flex-direction:column; gap:10px; }
.decision-head, .stage-card-head, .report-card-head { display:flex; align-items:center; justify-content:space-between; gap:10px; }
.tag { display:inline-flex; align-items:center; padding:1px 8px; border-radius:999px; font-size:11.5px; background:var(--bg); border:1px solid var(--line); color:var(--muted); white-space:nowrap; }
.tag-success { background:var(--accent-soft); border-color:var(--accent-line); color:var(--accent); }
.tag-warning { background:var(--warn-soft); border-color:transparent; color:var(--warn); }
.decision-options { display:flex; flex-direction:column; gap:6px; margin-top:10px; }
.decision-option { border:1px solid var(--line); border-radius:9px; padding:8px 10px; background:var(--bg); }
.decision-option.chosen { border-color:var(--accent-line); background:var(--accent-soft); }
.decision-option-head { display:flex; align-items:center; gap:7px; }
.option-dot { width:16px; height:16px; border-radius:50%; border:1px solid var(--line); display:inline-flex; align-items:center; justify-content:center; font-size:10px; background:var(--surface); flex-shrink:0; }
.decision-option.chosen .option-dot { background:var(--accent); border-color:var(--accent); color:#fff; }
.option-label { font-weight:600; font-size:13px; }
.option-desc { font-size:12px; color:var(--muted); margin:3px 0 0 23px; }
.chosen-line { margin:8px 0 0; font-size:13px; }
.resolution-note { margin-top:9px; font-size:12.5px; padding:8px 10px; border-left:2px solid var(--accent); background:var(--accent-soft); border-radius:0 8px 8px 0; white-space:pre-wrap; }
.resolution-note span { display:block; font-size:11px; font-weight:650; color:var(--accent); margin-bottom:2px; }
.board-chips { display:flex; flex-wrap:wrap; gap:7px; margin-top:10px; }
.board-chip { border:1px solid var(--line); background:var(--bg); border-radius:8px; padding:5px 10px; font-size:12.5px; }
.board-chip:hover { border-color:var(--accent-line); color:var(--accent); }
.report-card { text-align:left; width:100%; }
.report-card:hover { border-color:var(--accent-line); }
.empty-state { padding:40px 20px; text-align:center; color:var(--muted); }
.board-bar { display:flex; align-items:center; justify-content:space-between; gap:12px; padding:9px 18px; background:var(--surface); border-bottom:1px solid var(--line); flex-shrink:0; }
.board-meta { min-width:0; display:flex; flex-direction:column; gap:1px; }
#board-title { font-size:13.5px; font-weight:650; }
#board-note { font-size:12px; color:var(--muted); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; max-width:60vw; }
#board-note:empty { display:none; }
.board-nav { display:flex; align-items:center; gap:8px; flex-shrink:0; }
.board-nav button { border:1px solid var(--line); background:var(--surface); border-radius:8px; padding:5px 10px; font-size:12.5px; }
.board-nav button:disabled { opacity:.4; cursor:default; }
#board-pos { font-size:12px; color:var(--muted); min-width:44px; text-align:center; font-variant-numeric:tabular-nums; }
.canvas-scroll { flex:1; min-height:0; overflow:auto; padding:24px 28px 34px; }
.stage-wrap { min-height:100%; display:flex; align-items:flex-start; justify-content:center; }
.stage-wrap.actual { align-items:flex-start; justify-content:flex-start; }
#frame-scale { position:relative; overflow:hidden; background:var(--surface); border:1px solid var(--line); box-shadow:var(--shadow); flex-shrink:0; }
.stage-wrap.phone #frame-scale { border-radius:28px; border:6px solid var(--surface); box-shadow:0 18px 50px rgba(16,24,40,.16), 0 0 0 1px var(--line); }
#stage-frame { position:absolute; top:0; left:0; border:0; background:#fff; transform-origin:top left; display:block; }
.deck-wrap { width:100%; max-width:1680px; margin:0 auto; padding:20px 24px 64px; display:flex; flex-direction:column; gap:24px; }
.deck-hero { display:flex; align-items:center; justify-content:space-between; flex-wrap:wrap; gap:14px; padding:16px 20px; background:var(--surface); border:1px solid var(--line); border-radius:14px; }
.deck-hero-main { flex:1; min-width:240px; display:flex; flex-direction:column; gap:5px; }
.deck-hero-title-row { display:flex; align-items:center; gap:10px; flex-wrap:wrap; }
.deck-hero h2 { margin:0; font-size:16px; font-weight:650; }
.deck-hero-desc { margin:0; font-size:13px; color:var(--muted); line-height:1.6; }
.deck-hero-hint { font-size:11.5px; color:var(--muted); }
.deck-card { background:var(--surface); border:1px solid var(--line); border-radius:14px; overflow:visible; box-shadow:var(--shadow); scroll-margin-top:16px; transition:border-color .25s ease, box-shadow .25s ease; }
.deck-card.flash { border-color:var(--accent); box-shadow:0 0 0 3px var(--accent-soft), var(--shadow); }
.deck-card-head { position:sticky; top:0; z-index:6; display:flex; align-items:center; gap:12px; padding:10px 16px; border-bottom:1px solid var(--line); border-radius:13px 13px 0 0; background:color-mix(in srgb, var(--surface) 92%, transparent); backdrop-filter:blur(12px); -webkit-backdrop-filter:blur(12px); }
.deck-num { display:inline-flex; align-items:center; padding:2px 8px; border-radius:6px; background:var(--accent-soft); border:1px solid var(--accent-line); color:var(--accent); font-size:11.5px; font-weight:700; font-variant-numeric:tabular-nums; flex-shrink:0; }
.deck-card-meta { flex:1; min-width:0; }
.deck-card-meta h3 { margin:0; font-size:14px; font-weight:650; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.deck-card-sub, .deck-card-note { font-size:11.5px; color:var(--muted); white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.deck-card-actions { display:flex; align-items:center; gap:6px; flex-shrink:0; }
.deck-card-actions .pill-btn { min-height:28px; padding:0 9px; font-size:12px; }
.deck-card-actions .pill-btn.copied { color:var(--accent); border-color:var(--accent-line); background:var(--accent-soft); }
.deck-stage-wrap { width:100%; display:flex; justify-content:center; align-items:flex-start; overflow-x:hidden; background:#fff; border-radius:0 0 13px 13px; }
.deck-top-btn { position:fixed; right:22px; bottom:22px; z-index:25; display:inline-flex; align-items:center; gap:4px; height:34px; padding:0 13px; border-radius:999px; border:1px solid var(--line); background:color-mix(in srgb, var(--surface) 92%, transparent); backdrop-filter:blur(12px); -webkit-backdrop-filter:blur(12px); box-shadow:var(--shadow); font-size:12.5px; font-weight:600; color:var(--ink); }
.deck-top-btn:hover { border-color:var(--accent-line); color:var(--accent); }
.deck-stage-wrap.actual { overflow-x:auto; justify-content:flex-start; }
.deck-stage-wrap.phone { padding:22px 14px; background:var(--bg); }
.deck-frame-scale { position:relative; overflow:hidden; flex-shrink:0; background:#fff; }
.deck-stage-wrap.phone .deck-frame-scale { border-radius:26px; border:6px solid var(--surface); box-shadow:0 16px 42px rgba(16,24,40,.16), 0 0 0 1px var(--line); }
.deck-frame { position:absolute; top:0; left:0; border:0; background:#fff; transform-origin:top left; display:block; }
.report-wrap { max-width:860px; margin:0 auto; padding:24px 28px 48px; }
.prose { background:var(--surface); border:1px solid var(--line); border-radius:12px; padding:22px 26px; line-height:1.72; }
.prose h1, .prose h2, .prose h3, .prose h4 { line-height:1.35; margin:1.15em 0 .5em; }
.prose h1:first-child, .prose h2:first-child { margin-top:0; }
.prose h1 { font-size:21px; } .prose h2 { font-size:17px; } .prose h3 { font-size:15px; }
.prose p { margin:.6em 0; white-space:pre-wrap; }
.prose ul, .prose ol { padding-left:22px; }
.prose code { font-family:ui-monospace, SFMono-Regular, Menlo, monospace; font-size:12.5px; background:var(--bg); border:1px solid var(--line); border-radius:5px; padding:1px 5px; }
.prose pre { background:var(--bg); border:1px solid var(--line); border-radius:9px; padding:12px 14px; overflow:auto; }
.prose pre code { border:0; background:transparent; padding:0; }
.prose blockquote { margin:.7em 0; padding:4px 12px; border-left:3px solid var(--accent-line); color:var(--muted); }
.prose hr { border:0; border-top:1px solid var(--line); margin:1.2em 0; }
.prose table { border-collapse:collapse; width:100%; margin:.8em 0; font-size:13px; }
.prose th, .prose td { border:1px solid var(--line); padding:6px 9px; text-align:left; vertical-align:top; }
.report-html-frame { width:100%; min-height:70vh; border:1px solid var(--line); border-radius:12px; background:#fff; }
.compare-wrap { display:flex; flex-direction:column; gap:12px; }
.compare-head { display:flex; align-items:center; gap:8px; flex-wrap:wrap; }
.compare-check { display:flex; align-items:flex-start; gap:8px; padding:6px 0; border-bottom:1px dashed var(--line); }
.compare-check:last-child { border-bottom:0; }
.compare-mark { font-weight:700; }
.comments-drawer { position:fixed; top:52px; right:0; bottom:0; width:min(360px, 92vw); background:var(--surface); border-left:1px solid var(--line); box-shadow:var(--shadow); z-index:40; display:flex; flex-direction:column; }
.comments-drawer[hidden] { display:none; }
.drawer-head { display:flex; align-items:center; justify-content:space-between; padding:12px 14px; border-bottom:1px solid var(--line); font-weight:650; }
.drawer-body { padding:12px 14px 24px; overflow:auto; display:flex; flex-direction:column; gap:10px; }
.comment-card { border:1px solid var(--line); border-radius:10px; padding:10px 12px; }
.comment-head { display:flex; align-items:center; gap:6px; flex-wrap:wrap; margin-bottom:5px; }
.comment-number { font-weight:700; font-size:12.5px; }
.comment-board { border:0; background:transparent; padding:0; color:var(--accent); font-size:12px; text-decoration:underline; }
.comment-body { margin:0; white-space:pre-wrap; font-size:13px; }
.mobile-bar { display:none; }
.mobile-drawer { display:none; }
.mobile-only { display:none; }
@media (max-width: 899px) {
  body { display:block; overflow:hidden; }
  .topbar { height:48px; min-height:48px; padding:0 12px; gap:8px; }
  .sidebar { display:none !important; }
  .main { height:calc(100% - 48px); }
  .topbar .title-wrap h1 { font-size:14px; }
  .hide-mobile, .top-actions .hide-mobile { display:none !important; }
  .mobile-only { display:inline; }
  .pill-btn { min-height:30px; padding:0 8px; font-size:12px; }
  .overview-wrap, .report-wrap { padding:16px 12px 86px; }
  .deck-wrap { padding:14px 10px 86px; gap:16px; }
  .deck-card-head { flex-wrap:wrap; padding:10px 12px; }
  .deck-card-actions { width:100%; justify-content:flex-end; }
  .canvas-scroll { padding:14px 10px 82px; }
  .board-bar { padding:8px 12px; }
  #board-note { max-width:52vw; }
  .board-nav { display:none; }
  .mobile-bar { display:flex; position:fixed; left:0; right:0; bottom:0; height:56px; align-items:center; gap:8px; padding:6px 10px; background:var(--surface); border-top:1px solid var(--line); z-index:30; }
  .mobile-bar button { flex:1; min-height:42px; border:1px solid var(--line); border-radius:10px; background:var(--surface); font-size:13px; }
  .mobile-bar button:disabled { opacity:.4; }
  #m-dir { flex:1.25; font-weight:600; }
  .mobile-drawer { display:block; position:fixed; left:0; right:0; bottom:56px; max-height:68vh; overflow:auto; background:var(--surface); border-top:1px solid var(--line); border-radius:16px 16px 0 0; box-shadow:var(--shadow); z-index:35; padding:8px 10px 18px; }
  .mobile-drawer[hidden] { display:none; }
  .mobile-drawer-head { display:flex; align-items:center; justify-content:space-between; padding:6px 6px 8px; font-weight:650; }
  .comments-drawer { top:48px; width:100%; border-left:0; }
  .deck-top-btn { right:14px; bottom:68px; }
}
</style>
</head>
<body data-view="deck">
<header class="topbar">
  <a id="hub-back" class="pill-btn" href="/s/" hidden>${L.hubBack}</a>
  <button type="button" id="nav-toggle" class="icon-btn hide-mobile" aria-label="${L.navToggleLabel}" title="${L.directory}">≡</button>
  <div class="title-wrap"><h1 id="share-title">${escapeHtml(title)}</h1><span id="status-badge" class="badge ${status.tone}">${escapeHtml(status.label)}</span></div>
  <div class="top-actions">
    ${allBoards.length ? `<div class="top-actions hide-mobile">
      <button type="button" class="pill-btn active" id="mode-deck" data-goto="deck">${L.modeDeck}</button>
      <button type="button" class="pill-btn" id="mode-single" data-goto="single">${L.modeSingle}</button>
    </div>` : ""}
    <div id="zoom-controls" class="top-actions hide-mobile">
      <button type="button" class="pill-btn active" id="zoom-fit" data-zoom="fit">${L.zoomFit}</button>
      <button type="button" class="pill-btn" id="zoom-actual" data-zoom="actual">${L.zoomActual}</button>
    </div>
    <a id="open-board" class="pill-btn" target="_blank" rel="noopener"><span class="hide-mobile">${L.openNewWindow}</span><span class="mobile-only">${L.openFullPage}</span></a>
    ${commentsCount ? `<button type="button" class="pill-btn" id="comments-toggle">${L.comments} ${commentsCount}</button>` : ""}
  </div>
</header>
<aside class="sidebar" id="sidebar">
  <nav aria-label="${L.directoryLabel}">${nav}</nav>
</aside>
<main class="main" id="main">
  <section class="view" id="view-deck" data-view="deck">
    <div class="deck-wrap" id="deck-wrap">${renderDeckHtml(design, groups)}</div>
    <button type="button" class="deck-top-btn" id="deck-top-btn" hidden>${L.deckBackTop}</button>
  </section>
  <section class="view" id="view-overview" data-view="overview">
    <div class="overview-wrap">${renderOverviewHtml(design, groups)}</div>
  </section>
  <section class="view" id="view-board" data-view="board">
    <div class="board-bar">
      <div class="board-meta"><span id="board-title"></span><span id="board-note"></span></div>
      <div class="board-nav">
        <button type="button" id="prev-board">${L.prevPage}</button>
        <span id="board-pos"></span>
        <button type="button" id="next-board">${L.nextPage}</button>
      </div>
    </div>
    <div class="canvas-scroll" id="canvas-scroll">
      <div class="stage-wrap" id="stage-wrap">
        <div id="frame-scale">
          <iframe id="stage-frame" title="${L.stagePreview}" sandbox="allow-scripts" loading="lazy"${firstBoard ? ` src="${escapeHtml(firstSrc)}" data-board-id="${escapeHtml(firstBoard.id)}"` : ""}></iframe>
        </div>
      </div>
    </div>
  </section>
  <section class="view" id="view-report" data-view="report">
    <div class="report-wrap" id="report-body"></div>
  </section>
</main>
${commentsCount ? `<aside class="comments-drawer" id="comments-drawer" hidden>
  <div class="drawer-head"><span>${L.comments}</span><button type="button" class="icon-btn" id="comments-close" aria-label="${L.closeComments}">×</button></div>
  <div class="drawer-body">${renderCommentsHtml(design)}</div>
</aside>` : ""}
<div class="mobile-drawer" id="mobile-drawer" hidden>
  <div class="mobile-drawer-head"><span>${L.directory}</span><button type="button" class="icon-btn" id="mobile-drawer-close" aria-label="${L.closeDirectory}">×</button></div>
  <nav aria-label="${L.directoryLabel}">${nav}</nav>
</div>
<footer class="mobile-bar">
  <button type="button" id="m-prev">${L.prevPage}</button>
  <button type="button" id="m-dir">${L.dirDown}</button>
  <button type="button" id="m-next">${L.nextPage}</button>
</footer>
<script>
window.__SHARE__ = ${safeJsonForScript({ ...shareData, statusLabel: status.label, statusTone: status.tone })};
(function () {
  var data = window.__SHARE__ || { title: "", boards: [], reports: [] };
  var boards = data.boards || [];
  var reports = data.reports || [];
  var state = { view: "deck", boardId: boards[0] ? boards[0].id : null, reportId: null, zoom: "fit" };
  var measuredHeights = Object.create(null);
  var frame = document.getElementById("stage-frame");
  var frameScale = document.getElementById("frame-scale");
  var stageWrap = document.getElementById("stage-wrap");
  var canvasScroll = document.getElementById("canvas-scroll");
  var deckView = document.getElementById("view-deck");
  var deckTopBtn = document.getElementById("deck-top-btn");
  var hubBack = document.getElementById("hub-back");
  if (hubBack && /^https?:$/.test(location.protocol)) {
    var fromHub = new URLSearchParams(location.search).get("from") === "hub";
    var refSameHub = false;
    try {
      if (document.referrer) {
        var ru = new URL(document.referrer);
        refSameHub = ru.origin === location.origin && (ru.pathname === "/" || ru.pathname === "/s" || ru.pathname === "/s/" || ru.pathname === "/s/index.html");
      }
    } catch (e) {}
    if (fromHub || refSameHub) hubBack.hidden = false;
  }
  var modeDeckBtn = document.getElementById("mode-deck");
  var modeSingleBtn = document.getElementById("mode-single");
  var suppressSpyUntil = 0;
  var boardTitle = document.getElementById("board-title");
  var boardNote = document.getElementById("board-note");
  var boardPos = document.getElementById("board-pos");
  var prevBtn = document.getElementById("prev-board");
  var nextBtn = document.getElementById("next-board");
  var mPrev = document.getElementById("m-prev");
  var mNext = document.getElementById("m-next");
  var mDir = document.getElementById("m-dir");
  var openBoard = document.getElementById("open-board");
  var reportBody = document.getElementById("report-body");
  var mobileDrawer = document.getElementById("mobile-drawer");
  var commentsDrawer = document.getElementById("comments-drawer");
  var sidebar = document.getElementById("sidebar");
  var zoomFit = document.getElementById("zoom-fit");
  var zoomActual = document.getElementById("zoom-actual");

  function esc(value) {
    return String(value === undefined || value === null ? "" : value)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }
  function boardIndex(id) {
    for (var i = 0; i < boards.length; i += 1) if (boards[i].id === id) return i;
    return -1;
  }
  function currentBoard() {
    var index = boardIndex(state.boardId);
    return index >= 0 ? boards[index] : null;
  }
  function markActive() {
    var buttons = document.querySelectorAll("[data-goto]");
    for (var i = 0; i < buttons.length; i += 1) {
      var el = buttons[i];
      var kind = el.getAttribute("data-goto");
      var id = el.getAttribute("data-id");
      var active = false;
      if (kind === "overview") active = state.view === "overview";
      else if (kind === "deck") active = state.view === "deck";
      else if (kind === "single") active = state.view === "board";
      else if (kind === "board") active = (state.view === "board" || state.view === "deck") && id === state.boardId;
      else if (kind === "report") active = state.view === "report" && id === state.reportId;
      if (active) el.classList.add("active"); else el.classList.remove("active");
    }
    if (modeDeckBtn) modeDeckBtn.classList.toggle("active", state.view === "deck");
    if (modeSingleBtn) modeSingleBtn.classList.toggle("active", state.view === "board");
  }
  function showView(view) {
    state.view = view;
    var views = document.querySelectorAll(".view");
    for (var i = 0; i < views.length; i += 1) {
      if (views[i].getAttribute("data-view") === view) views[i].classList.add("active");
      else views[i].classList.remove("active");
    }
    document.body.setAttribute("data-view", view);
    var isBoard = view === "board";
    var isZoomable = view === "board" || view === "deck";
    if (zoomFit) zoomFit.hidden = !isZoomable;
    if (zoomActual) zoomActual.hidden = !isZoomable;
    if (openBoard) openBoard.hidden = !isBoard;
    markActive();
    updateMobileBar();
  }
  function updateMobileBar() {
    var index = boardIndex(state.boardId);
    var inSlides = state.view === "board" || state.view === "deck";
    if (mPrev) mPrev.disabled = !inSlides || index <= 0;
    if (mNext) mNext.disabled = !inSlides || index < 0 || index >= boards.length - 1;
    if (mDir) {
      var label = "${L.dirDown}";
      if (inSlides && index >= 0 && boards.length) label = (index + 1) + "/" + boards.length + "${L.dirUpSuffix}";
      else if (state.view === "deck") label = "${L.deckDirUp}";
      else if (state.view === "report") label = "${L.reportDirUp}";
      else label = "${L.overviewDirUp}";
      mDir.textContent = label;
    }
  }
  function setHash(hash) {
    if (!hash) return;
    try { history.replaceState(null, "", hash); }
    catch (err) { location.hash = hash; }
  }
  function requestFrameSize(targetFrame) {
    var f = targetFrame || frame;
    try { if (f && f.contentWindow) f.contentWindow.postMessage({ mark: "design-share/1", type: "ping" }, "*"); } catch (err) { /* ignore */ }
  }
  function findByAttr(attr, value) {
    var list = document.querySelectorAll("[" + attr + "]");
    for (var i = 0; i < list.length; i += 1) if (list[i].getAttribute(attr) === value) return list[i];
    return null;
  }
  function layoutDeckCard(board) {
    var wrap = findByAttr("data-deck-wrap", board.id);
    var scaleBox = findByAttr("data-deck-scale", board.id);
    var iframe = wrap ? wrap.querySelector("iframe.deck-frame") : null;
    if (!wrap || !scaleBox || !iframe) return;
    var width = board.width || 1440;
    var isPhone = width <= 520;
    var baseHeight = board.height || (isPhone ? 844 : 760);
    var measured = measuredHeights[board.id] || 0;
    var height = Math.min(24000, Math.max(baseHeight, measured));
    iframe.style.width = width + "px";
    iframe.style.height = height + "px";
    if (state.zoom === "actual") {
      wrap.classList.remove("phone");
      wrap.classList.add("actual");
      iframe.style.transform = "none";
      scaleBox.style.width = width + "px";
      scaleBox.style.height = height + "px";
      return;
    }
    var rect = wrap.getBoundingClientRect();
    var padX = isPhone ? 28 : 0;
    var availW = Math.max(240, Math.floor((rect.width || 960) - padX));
    var expandToFill = !isPhone && !board.height && availW > width;
    var renderW = expandToFill ? availW : width;
    var scale = Math.min(1, availW / renderW);
    scale = Math.max(scale, 0.25);
    wrap.classList.remove("actual");
    if (isPhone) wrap.classList.add("phone"); else wrap.classList.remove("phone");
    iframe.style.width = renderW + "px";
    iframe.style.transform = scale === 1 ? "none" : "scale(" + scale + ")";
    scaleBox.style.width = Math.round(renderW * scale) + "px";
    scaleBox.style.height = Math.round(height * scale) + "px";
  }
  function layoutDeck() {
    if (state.view !== "deck") return;
    for (var i = 0; i < boards.length; i += 1) layoutDeckCard(boards[i]);
  }
  function scrollDeckToBoard(id, smooth) {
    var card = findByAttr("data-deck-board", id);
    if (!card) return;
    suppressSpyUntil = Date.now() + 650;
    state.boardId = id;
    markActive();
    updateMobileBar();
    if (typeof card.scrollIntoView === "function") {
      card.scrollIntoView({ behavior: smooth ? "smooth" : "auto", block: "start" });
    }
    card.classList.remove("flash");
    void card.offsetWidth;
    card.classList.add("flash");
    setTimeout(function () { card.classList.remove("flash"); }, 900);
  }
  function selectDeck(boardId, pushHash) {
    var targetId = boardId && boardIndex(boardId) >= 0 ? boardId : (state.boardId && boardIndex(state.boardId) >= 0 ? state.boardId : (boards[0] ? boards[0].id : null));
    state.boardId = targetId;
    showView("deck");
    document.title = data.title;
    if (pushHash) setHash(targetId ? "#deck=" + encodeURIComponent(targetId) : "#deck");
    layoutDeck();
    var deckFrames = document.querySelectorAll("iframe.deck-frame");
    for (var i = 0; i < deckFrames.length; i += 1) requestFrameSize(deckFrames[i]);
    if (boardId) scrollDeckToBoard(boardId, true);
    if (mobileDrawer) mobileDrawer.hidden = true;
  }
  function layoutBoard() {
    var board = currentBoard();
    if (!board || state.view !== "board") return;
    var width = board.width || 1440;
    var isPhone = width <= 520;
    var baseHeight = board.height || (isPhone ? 844 : 900);
    var measured = measuredHeights[board.id] || 0;
    var height = Math.min(24000, Math.max(baseHeight, measured));
    frame.style.width = width + "px";
    frame.style.height = height + "px";
    if (state.zoom === "actual") {
      stageWrap.classList.remove("phone");
      stageWrap.classList.add("actual");
      frame.style.transform = "none";
      frameScale.style.width = width + "px";
      frameScale.style.height = height + "px";
      return;
    }
    var rect = canvasScroll.getBoundingClientRect();
    var padX = isPhone ? 24 : 56;
    var padY = 48;
    var availW = Math.max(200, rect.width - padX);
    var availH = Math.max(200, rect.height - padY);
    var scale = Math.min(1, availW / width);
    // Single-screen phone mockups fit inside the viewport; tall desktop and mobile pages fit width and scroll vertically.
    if (isPhone && height <= baseHeight + 24) scale = Math.min(scale, availH / height);
    scale = Math.max(scale, 0.25);
    stageWrap.classList.remove("actual");
    if (isPhone) stageWrap.classList.add("phone"); else stageWrap.classList.remove("phone");
    frame.style.transform = "scale(" + scale + ")";
    frameScale.style.width = Math.round(width * scale) + "px";
    frameScale.style.height = Math.round(height * scale) + "px";
  }
  function setZoom(zoom) {
    state.zoom = zoom;
    if (zoomFit) zoomFit.classList.toggle("active", zoom === "fit");
    if (zoomActual) zoomActual.classList.toggle("active", zoom === "actual");
    layoutBoard();
    layoutDeck();
  }
  function selectBoard(id, pushHash) {
    var index = boardIndex(id);
    if (index < 0) return;
    var board = boards[index];
    state.boardId = id;
    showView("board");
    if (frame.getAttribute("data-board-id") !== id) {
      frame.setAttribute("data-board-id", id);
      frame.src = board.src;
    } else {
      requestFrameSize();
    }
    boardTitle.textContent = board.title;
    boardNote.textContent = board.note || "";
    boardPos.textContent = (index + 1) + " / " + boards.length;
    if (prevBtn) prevBtn.disabled = index <= 0;
    if (nextBtn) nextBtn.disabled = index >= boards.length - 1;
    if (openBoard) { openBoard.href = board.src; }
    document.title = board.title + " · " + data.title;
    if (pushHash) setHash("#board=" + encodeURIComponent(id));
    canvasScroll.scrollTop = 0;
    canvasScroll.scrollLeft = 0;
    layoutBoard();
    if (mobileDrawer) mobileDrawer.hidden = true;
  }
  function step(delta) {
    var index = boardIndex(state.boardId);
    if (index < 0 && boards.length) index = 0;
    if ((state.view !== "board" && state.view !== "deck") || index < 0) return;
    var next = index + delta;
    if (next >= 0 && next < boards.length) {
      if (state.view === "deck") {
        scrollDeckToBoard(boards[next].id, true);
        setHash("#deck=" + encodeURIComponent(boards[next].id));
      } else {
        selectBoard(boards[next].id, true);
      }
    }
  }
  function selectOverview(pushHash) {
    state.boardId = null;
    showView("overview");
    document.title = data.title;
    if (pushHash) setHash("#overview");
    if (mobileDrawer) mobileDrawer.hidden = true;
  }

  // ---- Markdown / HTML / compare report rendering -------------------------------------------------
  function inlineMd(text) {
    var out = esc(text);
    out = out.replace(/\u0060([^\u0060]+)\u0060/g, "<code>$1</code>");
    out = out.replace(/\\*\\*([^*]+)\\*\\*/g, "<strong>$1</strong>");
    out = out.replace(/\\*([^*]+)\\*/g, "<em>$1</em>");
    return out;
  }
  function mdToHtml(source) {
    var lines = String(source || "").replace(/\\r\\n/g, "\\n").split("\\n");
    var html = [];
    var i = 0;
    while (i < lines.length) {
      var line = lines[i];
      if (/^\\s*$/.test(line)) { i += 1; continue; }
      if (/^\\s*\u0060\u0060\u0060/.test(line)) {
        var fence = [];
        i += 1;
        while (i < lines.length && !/^\\s*\u0060\u0060\u0060/.test(lines[i])) { fence.push(lines[i]); i += 1; }
        i += 1;
        html.push("<pre><code>" + esc(fence.join("\\n")) + "</code></pre>");
        continue;
      }
      var heading = /^(#{1,6})\\s+(.*)$/.exec(line);
      if (heading) { var level = heading[1].length; html.push("<h" + level + ">" + inlineMd(heading[2].trim()) + "</h" + level + ">"); i += 1; continue; }
      if (/^\\s*(?:-{3,}|\\*{3,}|_{3,})\\s*$/.test(line)) { html.push("<hr>"); i += 1; continue; }
      if (/^\\s*>/.test(line)) {
        var quote = [];
        while (i < lines.length && /^\\s*>/.test(lines[i])) { quote.push(lines[i].replace(/^\\s*>\\s?/, "")); i += 1; }
        html.push("<blockquote>" + quote.map(inlineMd).join("<br>") + "</blockquote>");
        continue;
      }
      if (/^\\s*[-*+]\\s+/.test(line) || /^\\s*\\d+[.)]\\s+/.test(line)) {
        var ordered = /^\\s*\\d+[.)]\\s+/.test(line);
        var items = [];
        while (i < lines.length) {
          var match = ordered ? /^\\s*\\d+[.)]\\s+(.*)$/.exec(lines[i]) : /^\\s*[-*+]\\s+(.*)$/.exec(lines[i]);
          if (!match) break;
          items.push("<li>" + inlineMd(match[1].trim()) + "</li>");
          i += 1;
        }
        html.push(ordered ? "<ol>" + items.join("") + "</ol>" : "<ul>" + items.join("") + "</ul>");
        continue;
      }
      if (/^\\s*\\|.*\\|\\s*$/.test(line) && i + 1 < lines.length && /^\\s*\\|[\\s:|-]+\\|\\s*$/.test(lines[i + 1])) {
        var header = line.trim().replace(/^\\||\\|$/g, "").split("|").map(function (cell) { return inlineMd(cell.trim()); });
        i += 2;
        var rows = [];
        while (i < lines.length && /^\\s*\\|.*\\|\\s*$/.test(lines[i])) {
          var cells = lines[i].trim().replace(/^\\||\\|$/g, "").split("|").map(function (cell) { return "<td>" + inlineMd(cell.trim()) + "</td>"; }).join("");
          rows.push("<tr>" + cells + "</tr>");
          i += 1;
        }
        html.push("<table><thead><tr>" + header.map(function (cell) { return "<th>" + cell + "</th>"; }).join("") + "</tr></thead><tbody>" + rows.join("") + "</tbody></table>");
        continue;
      }
      var para = [];
      while (i < lines.length && !/^\\s*$/.test(lines[i]) && !/^(#{1,6})\\s+/.test(lines[i]) && !/^\\s*(?:[-*+]\\s+|\\d+[.)]\\s+|>|\u0060\u0060\u0060)/.test(lines[i])) {
        para.push(lines[i]);
        i += 1;
      }
      if (para.length) html.push("<p>" + para.map(inlineMd).join("<br>") + "</p>");
      else i += 1;
    }
    return html.join("\\n");
  }
  function renderCompare(body) {
    var verdict = body.verdict === "pass" ? "${L.verdictPass}" : body.verdict === "pass_with_notes" ? "${L.verdictNotes}" : "${L.verdictBlocked}";
    var tone = body.verdict === "pass" ? "tag-success" : body.verdict === "blocked" ? "tag-warning" : "tag";
    var parts = ["<div class=\\"compare-wrap\\">"];
    parts.push("<div class=\\"card\\"><div class=\\"compare-head\\"><span class=\\"tag " + tone + "\\">" + verdict + "</span>" + (body.baselineVersion ? "<span class=\\"muted\\">${L.baselinePrefix}" + esc(body.baselineVersion) + "</span>" : "") + "</div><p>" + esc(body.summary || "") + "</p></div>");
    if (body.pairs && body.pairs.length) {
      parts.push("<div class=\\"card\\"><h2>${L.pairsTitle}</h2>");
      body.pairs.forEach(function (pair) {
        parts.push("<div class=\\"compare-check\\"><span class=\\"compare-mark\\">" + (pair.matched ? "✓" : "✗") + "</span><div><strong>" + esc(pair.title || "") + "</strong>" + (pair.note ? "<div class=\\"muted\\">" + esc(pair.note) + "</div>" : "") + "</div></div>");
      });
      parts.push("</div>");
    }
    if (body.checklist && body.checklist.length) {
      parts.push("<div class=\\"card\\"><h2>${L.checklistTitle}</h2>");
      body.checklist.forEach(function (item) {
        parts.push("<div class=\\"compare-check\\"><span class=\\"compare-mark\\">" + (item.checked ? "✓" : "○") + "</span><div><strong>" + esc(item.label || "") + "</strong>" + (item.evidence ? "<div class=\\"muted\\">" + esc(item.evidence) + "</div>" : "") + "</div></div>");
      });
      parts.push("</div>");
    }
    parts.push("</div>");
    return parts.join("");
  }
  function renderReport(report) {
    reportBody.innerHTML = "";
    if (report.format === "html") {
      var frameEl = document.createElement("iframe");
      frameEl.className = "report-html-frame";
      frameEl.setAttribute("sandbox", "");
      frameEl.title = report.title;
      frameEl.srcdoc = report.content;
      reportBody.appendChild(frameEl);
      return;
    }
    if (report.format === "compare") {
      var parsed = null;
      try { parsed = JSON.parse(report.content); } catch (err) { parsed = null; }
      if (parsed && parsed.verdict) {
        var wrap = document.createElement("div");
        wrap.className = "compare-wrap";
        wrap.innerHTML = renderCompare(parsed);
        reportBody.appendChild(wrap);
        return;
      }
    }
    var article = document.createElement("article");
    article.className = "prose";
    article.innerHTML = mdToHtml(report.content);
    reportBody.appendChild(article);
  }
  function selectReport(id, pushHash) {
    var found = null;
    for (var i = 0; i < reports.length; i += 1) if (reports[i].id === id) found = reports[i];
    if (!found) return;
    state.reportId = id;
    showView("report");
    renderReport(found);
    reportBody.parentElement.scrollTop = 0;
    document.title = found.title + " · " + data.title;
    if (pushHash) setHash("#report=" + encodeURIComponent(id));
    if (mobileDrawer) mobileDrawer.hidden = true;
  }

  document.addEventListener("click", function (event) {
    var target = event.target && event.target.closest ? event.target.closest("[data-goto], [data-zoom], [data-single-board], [data-copy-board]") : null;
    if (!target) return;
    var copyBoard = target.getAttribute("data-copy-board");
    if (copyBoard) {
      var shareUrl = location.origin + location.pathname + "#deck=" + encodeURIComponent(copyBoard);
      var finishCopy = function () {
        var old = target.textContent;
        target.textContent = "${L.deckCopied}";
        target.classList.add("copied");
        setTimeout(function () { target.textContent = old; target.classList.remove("copied"); }, 1300);
      };
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(shareUrl).then(finishCopy, finishCopy);
      } else {
        try {
          var ta = document.createElement("textarea");
          ta.value = shareUrl;
          ta.style.position = "fixed";
          ta.style.opacity = "0";
          document.body.appendChild(ta);
          ta.select();
          document.execCommand("copy");
          ta.remove();
        } catch (e) {}
        finishCopy();
      }
      return;
    }
    var singleBoard = target.getAttribute("data-single-board");
    if (singleBoard) { selectBoard(singleBoard, true); return; }
    var zoom = target.getAttribute("data-zoom");
    if (zoom) { setZoom(zoom); return; }
    var kind = target.getAttribute("data-goto");
    var id = target.getAttribute("data-id") || "";
    var fromComments = Boolean(commentsDrawer && commentsDrawer.contains(target));
    if (kind === "overview") selectOverview(true);
    else if (kind === "deck") selectDeck(null, true);
    else if (kind === "single") selectBoard(state.boardId || (boards[0] && boards[0].id) || "", true);
    else if (kind === "board") {
      if (state.view === "deck") { scrollDeckToBoard(id, true); setHash("#deck=" + encodeURIComponent(id)); if (mobileDrawer) mobileDrawer.hidden = true; }
      else selectBoard(id, true);
      if (fromComments && commentsDrawer && window.innerWidth < 900) commentsDrawer.hidden = true;
    }
    else if (kind === "report") selectReport(id, true);
  });
  if (prevBtn) prevBtn.addEventListener("click", function () { step(-1); });
  if (nextBtn) nextBtn.addEventListener("click", function () { step(1); });
  if (mPrev) mPrev.addEventListener("click", function () { step(-1); });
  if (mNext) mNext.addEventListener("click", function () { step(1); });
  if (mDir) mDir.addEventListener("click", function () { mobileDrawer.hidden = !mobileDrawer.hidden; });
  var mobileClose = document.getElementById("mobile-drawer-close");
  if (mobileClose) mobileClose.addEventListener("click", function () { mobileDrawer.hidden = true; });
  var navToggle = document.getElementById("nav-toggle");
  if (navToggle) navToggle.addEventListener("click", function () {
    document.body.classList.toggle("sidebar-collapsed");
    layoutBoard();
    layoutDeck();
  });
  var commentsToggle = document.getElementById("comments-toggle");
  if (commentsToggle && commentsDrawer) commentsToggle.addEventListener("click", function () { commentsDrawer.hidden = !commentsDrawer.hidden; });
  var commentsClose = document.getElementById("comments-close");
  if (commentsClose && commentsDrawer) commentsClose.addEventListener("click", function () { commentsDrawer.hidden = true; });
  function handleKey(event) {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    if (state.view !== "board" && state.view !== "deck") return;
    var tag = (event.target && event.target.tagName) || "";
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
    event.preventDefault();
    step(event.key === "ArrowRight" ? 1 : -1);
  }
  document.addEventListener("keydown", handleKey);
  // Keys pressed while focus sits inside the artboard still flip pages; opaque frames report size and nav via postMessage.
  function bindFrameKeys(targetFrame) {
    var f = targetFrame || frame;
    try { if (f && f.contentWindow) f.contentWindow.addEventListener("keydown", handleKey); } catch (err) { /* opaque frame */ }
  }
  function findSourceFrame(source) {
    if (frame && source === frame.contentWindow) return frame;
    var list = document.querySelectorAll("iframe.deck-frame");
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
    if (payload.type === "nav" && (payload.delta === -1 || payload.delta === 1)) {
      step(payload.delta);
      return;
    }
    if (payload.type === "size" && typeof payload.height === "number" && isFinite(payload.height) && payload.height > 0) {
      var boardId = sourceFrame.getAttribute("data-board-id");
      if (!boardId) return;
      var next = Math.min(24000, Math.max(120, Math.ceil(payload.height)));
      if (measuredHeights[boardId] !== next) {
        measuredHeights[boardId] = next;
        if (state.view === "board" && state.boardId === boardId) layoutBoard();
        if (state.view === "deck") {
          var idx = boardIndex(boardId);
          if (idx >= 0) layoutDeckCard(boards[idx]);
        }
      }
    }
  });
  frame.addEventListener("load", function () { bindFrameKeys(frame); requestFrameSize(frame); });
  bindFrameKeys(frame);
  requestFrameSize(frame);
  var deckFrames = document.querySelectorAll("iframe.deck-frame");
  for (var di = 0; di < deckFrames.length; di += 1) {
    (function (df) {
      df.addEventListener("load", function () { bindFrameKeys(df); requestFrameSize(df); });
    })(deckFrames[di]);
  }
  if (deckTopBtn && deckView) {
    deckTopBtn.addEventListener("click", function () {
      deckView.scrollTo({ top: 0, behavior: "smooth" });
    });
  }
  if (deckView) {
    var spyRaf = 0;
    deckView.addEventListener("scroll", function () {
      if (deckTopBtn) deckTopBtn.hidden = deckView.scrollTop < 480;
      if (spyRaf || state.view !== "deck" || Date.now() < suppressSpyUntil) return;
      spyRaf = requestAnimationFrame(function () {
        spyRaf = 0;
        var topLine = deckView.getBoundingClientRect().top + 96;
        var current = boards[0] ? boards[0].id : null;
        for (var i = 0; i < boards.length; i += 1) {
          var el = findByAttr("data-deck-board", boards[i].id);
          if (!el) continue;
          if (el.getBoundingClientRect().top <= topLine) current = boards[i].id;
          else break;
        }
        if (current && current !== state.boardId) {
          state.boardId = current;
          markActive();
          updateMobileBar();
        }
      });
    }, { passive: true });
  }
  window.addEventListener("resize", function () { layoutBoard(); layoutDeck(); });
  window.addEventListener("hashchange", function () { routeFromHash(); });
  function routeFromHash() {
    var hash = (location.hash || "").replace(/^#/, "");
    if (hash === "overview") { selectOverview(false); return true; }
    if (hash === "deck") { selectDeck(null, false); return true; }
    if (hash.indexOf("deck=") === 0) {
      var deckBoard = decodeURIComponent(hash.slice(5));
      if (boardIndex(deckBoard) >= 0) { selectDeck(deckBoard, false); return true; }
    }
    if (hash.indexOf("board=") === 0) {
      var board = decodeURIComponent(hash.slice(6));
      if (boardIndex(board) >= 0) { selectBoard(board, false); return true; }
    }
    if (hash.indexOf("report=") === 0) {
      var reportId = decodeURIComponent(hash.slice(7));
      for (var i = 0; i < reports.length; i += 1) if (reports[i].id === reportId) { selectReport(reportId, false); return true; }
    }
    return false;
  }
  if (!routeFromHash()) {
    if (boards.length >= 1) selectDeck(null, false);
    else selectOverview(false);
  }
  if (zoomFit) zoomFit.classList.toggle("active", state.zoom === "fit");
  if (zoomActual) zoomActual.classList.toggle("active", state.zoom === "actual");
})();
</script>
</body>
</html>
`;
}
