import { buildSrcdocBootScript } from "./canvas/boot-script";
import { SHARE_RUNTIME_SOURCE } from "./canvas/generated/share-runtime-source";
import { PROTOCOL_MARK } from "./canvas/runtime-constants";
import { escapeHtml, safeJsonForScript } from "./html-utils";
import { PRECISION_TOKENS_CSS } from "./precision-tokens";
import type { ExportSnapshot, ReportArtboard, ReportDesign, ReportStage } from "./report";

/**
 * The single-design share workbench: a read-only, offline, self-contained reader built on the
 * Obsidian & Porcelain precision design system — overview, collapsible outline, continuous
 * presentation deck, single-artboard inspection, interactive Demo Mode, infinite spatial
 * storytelling whiteboard, attached reports and comments.
 * Seamlessly collapses duplicate chrome when embedded inside Keyway (`html.kw-embed`).
 * Inline CSS/JS only; zero remote fonts, scripts or images.
 */

export type ShareHtmlLang = "zh-CN" | "en";

export interface DesignShareRenderOptions {
  lang?: ShareHtmlLang;
}

const REPORT_KIND_LABELS: Record<ShareHtmlLang, Record<string, string>> = {
  "zh-CN": { research: "调研", review: "评审", verify: "验证", note: "备注" }, // i18n-ignore
  en: { research: "Research", review: "Review", verify: "Verify", note: "Note" },
};

const DESIGN_SHARE_FRAME_MARKER = "/*design-share-frame/1*/";

const SHARE_BOOT_CORE = buildSrcdocBootScript().replace(
  `var MARK=${JSON.stringify(PROTOCOL_MARK)};`,
  `var MARK="design-share/1";`,
);

/**
 * Synchronous head bootstrap injected BEFORE any artboard `<script>` in exported bundles.
 * Composes the shared `buildSrcdocBootScript` (`__dcState` + `matchMedia` override) with
 * synchronous `#dcShare=` / `window.name` hydration so opaque-origin sandboxed iframes share
 * cross-board state and motion settings with zero boot race condition.
 */
export const DESIGN_SHARE_BOOT_SCRIPT = [
  "/*design-share-boot/1*/",
  "(function(){",
  "var seed={};",
  "try{var h=typeof location==='object'&&typeof location.hash==='string'?location.hash:'';if(h.indexOf('#dcShare=')===0){seed=JSON.parse(decodeURIComponent(h.slice(9)))||{};}else if(typeof window.name==='string'&&window.name.indexOf('dcShare:')===0){seed=JSON.parse(window.name.slice(8))||{};}}catch(e){seed={};}",
  "window.__DC_SHARE_SEED__=seed;",
  "window.__DC_SHARE_MODE__=seed.mode||'review';",
  "var m=seed.motion&&typeof seed.motion==='object'?seed.motion:{};",
  "window.__DC_SHARE_MOTION__={speed:typeof m.speed==='number'&&m.speed>0?m.speed:1,reduced:m.reduced===true};",
  "})();",
  SHARE_BOOT_CORE,
  "(function(){",
  "var seed=window.__DC_SHARE_SEED__||{};",
  "try{delete window.__DC_SHARE_SEED__;}catch(e){window.__DC_SHARE_SEED__=undefined;}",
  "if(seed.state&&typeof seed.state==='object'&&!Array.isArray(seed.state)&&window.__dcState&&typeof window.__dcState.__applyHost==='function'){window.__dcState.__applyHost(seed.state);}",
  "if(window.__DC_SHARE_MOTION__&&window.__DC_SHARE_MOTION__.reduced&&typeof window.__dcSetReducedMotion==='function'){window.__dcSetReducedMotion(true);}",
  "})();",
].join("");

/**
 * Lightweight inline script injected into copied HTML artboards inside an export bundle so the sandboxed
 * viewer (`sandbox="allow-scripts"`, opaque origin) can:
 * 1. Hide redundant top-level prototype-switcher ribbons (`<nav class="proto-ribbon">` etc.) in review modes.
 * 2. Neutralize `100vh`/`100dvh` height rules in review modes (preserved in full-viewport Demo Mode).
 * 3. Size each artboard to its real document height, route intra-artboard `data-dc-link` / `.html` links,
 *    and drive live Motion Debug controls (`1x/0.25x/0.1x`, Replay, `prefers-reduced-motion`) & `__dcState`.
 */
export const DESIGN_SHARE_FRAME_SCRIPT = [
  DESIGN_SHARE_FRAME_MARKER,
  "(function(){if(!window.parent||window.parent===window)return;",
  "var M='design-share/1',last=-1,timer=0,isDemo=window.__DC_SHARE_MODE__==='demo';",
  "var curSpeed=(window.__DC_SHARE_MOTION__&&window.__DC_SHARE_MOTION__.speed)||1;",
  "var curReduced=Boolean(window.__DC_SHARE_MOTION__&&window.__DC_SHARE_MOTION__.reduced);",
  "var RED_ID='__dc_share_reduced_style';",
  "function applyAnim(a){try{if(curReduced){if(a.playState==='running')a.finish();return;}if(a.playbackRate!==curSpeed)a.playbackRate=curSpeed;}catch(e){}}",
  "function applyAllAnim(){if(typeof document.getAnimations!=='function')return;try{var list=document.getAnimations();for(var i=0;i<list.length;i+=1)applyAnim(list[i]);}catch(e){}}",
  "if(typeof Element!=='undefined'&&typeof Element.prototype.animate==='function'){var _oa=Element.prototype.animate;Element.prototype.animate=function(){var a=_oa.apply(this,arguments);applyAnim(a);return a;};}",
  "function syncMotion(){var r=document.documentElement;if(r){r.style.setProperty('--dc-motion-scale',curReduced?'0':String(curSpeed>0?1/curSpeed:1));if(curReduced)r.setAttribute('data-dc-reduced-motion','true');else r.removeAttribute('data-dc-reduced-motion');}var ex=document.getElementById(RED_ID);if(curReduced){if(!ex){var st=document.createElement('style');st.id=RED_ID;st.textContent='*,*::before,*::after{animation-duration:0.01ms!important;animation-iteration-count:1!important;transition-duration:0.01ms!important;scroll-behavior:auto!important;}';(document.head||document.documentElement).appendChild(st);}}else if(ex){ex.remove();}if(typeof window.__dcSetReducedMotion==='function'){try{window.__dcSetReducedMotion(curReduced);}catch(e){}}try{window.dispatchEvent(new CustomEvent('dc:reduced-motion',{detail:{reduced:curReduced}}));}catch(e){}applyAllAnim();}",
  "function replayMotion(){if(typeof document.getAnimations==='function'){try{var list=document.getAnimations();for(var i=0;i<list.length;i+=1){try{list[i].cancel();list[i].play();applyAnim(list[i]);}catch(e){}}}catch(e){}}try{window.dispatchEvent(new CustomEvent('dc:replay',{detail:{speed:curSpeed,reduced:curReduced}}));}catch(e){}}",
  "document.addEventListener('animationstart',function(){if(curSpeed!==1||curReduced)applyAllAnim();},true);",
  "document.addEventListener('transitionrun',function(){if(curSpeed!==1||curReduced)applyAllAnim();},true);",
  "if(curSpeed!==1||curReduced)syncMotion();",
  "function isProtoRibbon(el){",
  "if(!el||el.nodeType!==1)return false;",
  "var tag=el.tagName;if(tag==='SCRIPT'||tag==='STYLE'||tag==='LINK')return false;",
  "var cls=typeof el.className==='string'?el.className:'';",
  "var aria=el.getAttribute('aria-label')||'';",
  "var dcId=el.getAttribute('data-dc-id')||'';",
  "var explicit=/\\b(?:proto-ribbon|canvas-nav|artboard-nav|deck-nav|prototype-nav)\\b/i.test(cls)||/画布导航|原型导航|页面切换|artboard\\s*nav/i.test(aria)||/^(?:ribbon|proto-ribbon|canvas-nav)$/i.test(dcId);", // i18n-ignore
  "if(tag!=='NAV'&&!explicit)return false;",
  "if(el.querySelector('h1,input,select,textarea'))return false;",
  "var links=el.querySelectorAll('a');if(links.length<2)return false;",
  "var hit=0;for(var i=0;i<links.length;i+=1){",
  "var a=links[i],href=(a.getAttribute('href')||'').trim();",
  "if(a.hasAttribute('data-dc-link')||(href&&!/^(?:[a-z][a-z0-9+.-]*:|\\/\\/|#)/i.test(href)&&/\\.html?(?:[?#].*)?$/i.test(href)))hit+=1;",
  "}",
  "return hit>=2&&hit/links.length>=0.75;",
  "}",
  "function hideProtoRibbon(){",
  "if(isDemo)return;",
  "var b=document.body;if(!b)return;",
  "for(var i=0;i<b.children.length;i+=1){",
  "var el=b.children[i];if(!el||el.tagName==='SCRIPT'||el.tagName==='STYLE'||el.tagName==='LINK')continue;",
  "if(isProtoRibbon(el)){el.setAttribute('data-share-hidden-nav','1');el.style.setProperty('display','none','important');}",
  "break;",
  "}",
  "}",
  "function neutralizeRules(rules){",
  "if(!rules)return;",
  "for(var i=0;i<rules.length;i+=1){",
  "var r=rules[i];if(!r)continue;",
  "if(r.style){",
  "var mh=r.style.getPropertyValue('min-height');",
  "if(mh&&/\\d(?:d|s|l)?vh\\b/i.test(mh))r.style.setProperty('min-height','0px',r.style.getPropertyPriority('min-height'));",
  "var h=r.style.getPropertyValue('height');",
  "if(h&&/^100(?:\\.0+)?(?:d|s|l)?vh$/i.test(h.trim()))r.style.setProperty('height','auto',r.style.getPropertyPriority('height'));",
  "}",
  "if(r.cssRules)neutralizeRules(r.cssRules);",
  "}",
  "}",
  "function neutralizeVh(){",
  "if(isDemo)return;",
  "if(!document.getElementById('__dc_share_vh_fix')){",
  "var st=document.createElement('style');st.id='__dc_share_vh_fix';",
  "st.textContent='html,body{height:auto!important;min-height:0!important;}';",
  "(document.head||document.documentElement).appendChild(st);",
  "}",
  "var sheets=document.styleSheets||[];",
  "for(var i=0;i<sheets.length;i+=1){try{neutralizeRules(sheets[i].cssRules);}catch(e){}}",
  "var nodes=document.querySelectorAll('[style*=\"vh\"]');",
  "for(var j=0;j<nodes.length;j+=1){",
  "var s=nodes[j].style;",
  "if(s.minHeight&&/\\d(?:d|s|l)?vh\\b/i.test(s.minHeight))s.minHeight='0px';",
  "if(s.height&&/^100(?:\\.0+)?(?:d|s|l)?vh$/i.test(s.height.trim()))s.height='auto';",
  "}",
  "}",
  "function prepare(){hideProtoRibbon();neutralizeVh();}",
  "function measure(){",
  "var b=document.body,d=document.documentElement;if(!b)return 0;",
  "var bottom=0,ch=b.children;",
  "for(var i=0;i<ch.length;i+=1){",
  "var el=ch[i];if(!el||el.tagName==='SCRIPT'||el.tagName==='STYLE'||el.tagName==='LINK')continue;",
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
  "function send(){if(timer){clearTimeout(timer);timer=0;}prepare();var h=measure();if(!h||Math.abs(h-last)<2)return;last=h;try{window.parent.postMessage({mark:M,type:'size',height:h},'*');}catch(e){}}",
  "function schedule(){if(!timer)timer=setTimeout(send,16);}",
  "if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',send);else send();",
  "window.addEventListener('load',function(){send();setTimeout(send,120);});window.addEventListener('resize',schedule);",
  "if(document.fonts&&document.fonts.ready)document.fonts.ready.then(schedule).catch(function(){});",
  "if(typeof ResizeObserver==='function'){var ro=new ResizeObserver(schedule);if(document.documentElement)ro.observe(document.documentElement);if(document.body)ro.observe(document.body);}",
  "if(typeof MutationObserver==='function'){var mo=new MutationObserver(schedule);mo.observe(document.documentElement||document,{childList:true,subtree:true,attributes:true,characterData:true});}",
  "window.addEventListener('message',function(ev){if(!ev.data||ev.data.mark!==M)return;if(ev.data.type==='ping'){last=-1;send();return;}if(ev.data.type==='motion'){if(typeof ev.data.speed==='number'&&ev.data.speed>0)curSpeed=ev.data.speed;if(typeof ev.data.reduced==='boolean')curReduced=ev.data.reduced;syncMotion();if(ev.data.replay)replayMotion();return;}if(ev.data.type==='dc-state-sync'&&window.__dcState&&typeof window.__dcState.__applyHost==='function'){window.__dcState.__applyHost(ev.data.state);}});",
  "document.addEventListener('click',function(ev){if(ev.defaultPrevented||ev.metaKey||ev.ctrlKey||ev.shiftKey||ev.altKey||ev.button!==0)return;var a=ev.target&&ev.target.closest?ev.target.closest('a[data-dc-link],button[data-dc-link],[data-dc-link],a[href]'):null;if(!a||a.getAttribute('target')==='_blank')return;var dc=(a.getAttribute('data-dc-link')||'').trim();var href=(a.getAttribute('href')||'').trim();var target=dc;if(!target&&href&&!/^(?:[a-z][a-z0-9+.-]*:|\\/\\/|#)/i.test(href)&&/\\.html?(?:[?#].*)?$/i.test(href))target=href.replace(/^\\.\\//,'').split(/[?#]/)[0];if(!target)return;ev.preventDefault();try{window.parent.postMessage({mark:M,type:'nav-board',target:target},'*');}catch(e){}},false);",
  "document.addEventListener('keydown',function(ev){if(ev.key==='Escape'){try{window.parent.postMessage({mark:M,type:isDemo?'demo-exit':'escape'},'*');}catch(e){}return;}if(ev.key!=='ArrowLeft'&&ev.key!=='ArrowRight')return;var tag=(ev.target&&ev.target.tagName)||'';if(tag==='INPUT'||tag==='TEXTAREA'||tag==='SELECT')return;try{window.parent.postMessage({mark:M,type:'nav',delta:ev.key==='ArrowRight'?1:-1},'*');}catch(e){}});",
  "})();",
].join("");

/** Injects synchronous state/motion bootstrap + auto-height/navigation script into an exported artboard copy (idempotent). */
export function injectDesignShareFrameScript(html: string): string {
  if (html.includes(DESIGN_SHARE_FRAME_MARKER)) return html;
  let out = html;
  const bootSnippet = `<script>${DESIGN_SHARE_BOOT_SCRIPT}</script>`;
  const headOpen = /<head\b[^>]*>/i;
  if (headOpen.test(out)) out = out.replace(headOpen, match => `${match}${bootSnippet}`);
  else out = `${bootSnippet}${out}`;
  const snippet = `<script>${DESIGN_SHARE_FRAME_SCRIPT}</script>`;
  const closingBody = /<\/body>/i;
  if (closingBody.test(out)) return out.replace(closingBody, `${snippet}</body>`);
  const closingHtml = /<\/html>/i;
  if (closingHtml.test(out)) return out.replace(closingHtml, `${snippet}</html>`);
  return `${out}${snippet}`;
}

/** Tiny zero-duplication offline entry (`demo.html`) that launches `index.html?mode=demo` immediately. */
export function renderDemoRedirectHtml(title: string, options?: DesignShareRenderOptions): string {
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

// Labels inside the offline share page support both zh-CN (default) and en, including live in-page toggle.
const LABELS_ZH = {
  stageFallback: "画板", // i18n-ignore
  approved: "已确认", // i18n-ignore
  implementing: "施工中", // i18n-ignore
  delivered: "已落地", // i18n-ignore
  pending: "待确认", // i18n-ignore
  revising: "修订中", // i18n-ignore
  draft: "草稿", // i18n-ignore
  navEmpty: "本章暂无画板", // i18n-ignore
  attachedReports: "内附报告", // i18n-ignore
  navOverview: "总览与决策", // i18n-ignore
  modeOverview: "总览", // i18n-ignore
  modeDeck: "演讲", // i18n-ignore
  modeSingle: "单页", // i18n-ignore
  modeDemo: "演示", // i18n-ignore
  modeSpatial: "白板", // i18n-ignore
  spatialStoryStart: "分步讲解 (S)", // i18n-ignore
  spatialStoryNext: "引出下一个", // i18n-ignore
  spatialStoryPrev: "上一步", // i18n-ignore
  spatialStoryFit: "看全局", // i18n-ignore
  spatialStoryReset: "重头讲", // i18n-ignore
  spatialStoryExit: "退出讲解", // i18n-ignore
  spatialBranchPrefix: "引出", // i18n-ignore
  inkLaser: "激光笔", // i18n-ignore
  inkPen: "画笔", // i18n-ignore
  inkClear: "清屏", // i18n-ignore
  demoDesktop: "桌面", // i18n-ignore
  demoMobile: "手机 390", // i18n-ignore
  demoReplay: "重播", // i18n-ignore
  demoReduced: "减弱动效", // i18n-ignore
  demoReset: "重置状态", // i18n-ignore
  demoCopy: "复制演示链接", // i18n-ignore
  demoCopied: "已复制演示链接", // i18n-ignore
  copyFailed: "复制失败", // i18n-ignore
  demoExit: "返回评审", // i18n-ignore
  demoExpand: "演示控制", // i18n-ignore
  deckCountSuffix: " 页画板", // i18n-ignore
  deckOpenSingle: "单页查看", // i18n-ignore
  deckCopyLink: "复制定位链接", // i18n-ignore
  deckCopied: "已复制", // i18n-ignore
  deckBackTop: "顶部", // i18n-ignore
  hubBack: "分享中心", // i18n-ignore
  deckViewOverview: "总览与决策", // i18n-ignore
  overviewGoal: "设计目标", // i18n-ignore
  overviewSummary: "概要", // i18n-ignore
  overviewAudience: "目标用户", // i18n-ignore
  overviewGoalSummary: "目标与概要", // i18n-ignore
  scope: "范围", // i18n-ignore
  outOfScope: "不包含", // i18n-ignore
  recommended: "推荐", // i18n-ignore
  adopted: "已采纳", // i18n-ignore
  decided: "已拍板", // i18n-ignore
  converged: "已收敛", // i18n-ignore
  dropped: "已放弃", // i18n-ignore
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
  navToggleLabel: "收起或展开目录 ([)", // i18n-ignore
  directory: "目录", // i18n-ignore
  zoomFit: "适应", // i18n-ignore
  zoomActual: "1:1", // i18n-ignore
  openNewWindow: "新窗口打开原页", // i18n-ignore
  openFullPage: "原页", // i18n-ignore
  comments: "批注", // i18n-ignore
  themeToggle: "切换浅色 / 深色主题", // i18n-ignore
  directoryLabel: "章节目录", // i18n-ignore
  prevPage: "上一页", // i18n-ignore
  nextPage: "下一页", // i18n-ignore
  stagePreview: "画板预览", // i18n-ignore
  closeComments: "关闭批注", // i18n-ignore
  closeDirectory: "关闭目录", // i18n-ignore
  dirDown: "目录", // i18n-ignore
  viewModeLabel: "视图模式", // i18n-ignore
  zoomModeLabel: "缩放模式", // i18n-ignore
  dirUpSuffix: " 目录", // i18n-ignore
  reportDirUp: "报告 · 目录", // i18n-ignore
  overviewDirUp: "总览 · 目录", // i18n-ignore
  verdictPass: "通过", // i18n-ignore
  verdictNotes: "通过但有备注", // i18n-ignore
  verdictBlocked: "阻塞", // i18n-ignore
  baselinePrefix: "基线 ", // i18n-ignore
  pairsTitle: "画板对照", // i18n-ignore
  checklistTitle: "检查清单", // i18n-ignore
  langSwitch: "EN",
  langSwitchTitle: "Switch to English",
};

type ShareLabels = typeof LABELS_ZH;

const LABELS_EN: ShareLabels = {
  stageFallback: "Artboards",
  approved: "Approved",
  implementing: "Implementing",
  delivered: "Delivered",
  pending: "In review",
  revising: "Revising",
  draft: "Draft",
  navEmpty: "No artboards in this chapter",
  attachedReports: "Attached reports",
  navOverview: "Overview & decisions",
  modeOverview: "Overview",
  modeDeck: "Deck",
  modeSingle: "Single",
  modeDemo: "Demo",
  modeSpatial: "Board",
  spatialStoryStart: "Story (S)",
  spatialStoryNext: "Reveal next",
  spatialStoryPrev: "Prev",
  spatialStoryFit: "Fit all",
  spatialStoryReset: "Restart",
  spatialStoryExit: "Exit story",
  spatialBranchPrefix: "Next",
  inkLaser: "Laser",
  inkPen: "Pen",
  inkClear: "Clear",
  demoDesktop: "Desktop",
  demoMobile: "Phone 390",
  demoReplay: "Replay",
  demoReduced: "Reduced",
  demoReset: "Reset state",
  demoCopy: "Copy demo link",
  demoCopied: "Demo link copied",
  copyFailed: "Copy failed",
  demoExit: "Exit demo",
  demoExpand: "Demo controls",
  deckCountSuffix: " pages",
  deckOpenSingle: "Open single page",
  deckCopyLink: "Copy section link",
  deckCopied: "Copied",
  deckBackTop: "Top",
  hubBack: "Share Hub",
  deckViewOverview: "Overview & decisions",
  overviewGoal: "Design goal",
  overviewSummary: "Summary",
  overviewAudience: "Audience",
  overviewGoalSummary: "Goal & summary",
  scope: "In scope",
  outOfScope: "Out of scope",
  recommended: "Recommended",
  adopted: "Chosen",
  decided: "Decided",
  converged: "Converged",
  dropped: "Dropped",
  pendingDecision: "Open",
  chosenPrefix: "Selected: ",
  conclusion: "Resolution",
  decisions: "Decisions",
  chapters: "Chapters",
  boardUnit: "artboards",
  emptyOverview: "No overview content yet",
  noComments: "No comments yet",
  commentResolved: "Resolved",
  commentSent: "Sent",
  commentPending: "Pending",
  resolutionResult: "Resolution",
  navToggleLabel: "Toggle directory ([)",
  directory: "Directory",
  zoomFit: "Fit",
  zoomActual: "1:1",
  openNewWindow: "Open page in new tab",
  openFullPage: "Source",
  comments: "Comments",
  themeToggle: "Toggle light / dark theme",
  directoryLabel: "Chapters directory",
  prevPage: "Prev",
  nextPage: "Next",
  stagePreview: "Artboard preview",
  closeComments: "Close comments",
  closeDirectory: "Close directory",
  dirDown: "Index",
  viewModeLabel: "View mode",
  zoomModeLabel: "Zoom mode",
  dirUpSuffix: " Index",
  reportDirUp: "Report · Index",
  overviewDirUp: "Overview · Index",
  verdictPass: "Pass",
  verdictNotes: "Pass with notes",
  verdictBlocked: "Blocked",
  baselinePrefix: "Baseline ",
  pairsTitle: "Artboard comparison",
  checklistTitle: "Checklist",
  langSwitch: "中文", // i18n-ignore
  langSwitchTitle: "切换到中文", // i18n-ignore
};

interface StageGroup {
  stage: ReportStage;
  artboards: ReportArtboard[];
}

function isImageDataUri(value: string | undefined): boolean {
  return typeof value === "string" && /^data:image\/(?:png|jpe?g|webp|gif|avif|bmp|svg\+xml);/i.test(value.trim());
}

function isImageArtboard(artboard: ReportArtboard, src?: string): boolean {
  if (artboard.kind === "image") return true;
  if (isImageDataUri(artboard.relPath) || isImageDataUri(artboard.file) || (src && isImageDataUri(src))) return true;
  const target = (artboard.file || artboard.relPath || "").split(/[?#]/)[0] ?? "";
  return /\.(?:png|jpe?g|webp|gif|avif|bmp|svg)$/i.test(target);
}

function normalizeGroups(design: ReportDesign, L: ShareLabels): StageGroup[] {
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
  if (isImageDataUri(artboard.relPath) || isImageDataUri(artboard.file)) return true;
  const rel = artboard.relPath ?? (design.exportPath ? `${design.exportPath}/${artboard.file}` : "");
  return rel.length > 0 && !rel.startsWith("/") && !rel.includes("\\") && !rel.includes("..") && !rel.includes("\0");
}

function encodeRelPath(relPath: string): string {
  return relPath.split("/").map(segment => encodeURIComponent(segment)).join("/");
}

function artboardSrc(artboard: ReportArtboard, design: ReportDesign): string {
  if (isImageDataUri(artboard.relPath)) return artboard.relPath!.trim();
  if (isImageDataUri(artboard.file)) return artboard.file.trim();
  const rel = artboard.relPath ?? `${design.exportPath ?? ""}/${artboard.file}`;
  return `./${encodeRelPath(rel)}`;
}

function statusOf(design: ReportDesign, L: ShareLabels): { label: string; tone: "success" | "warning" | "info" | "neutral" } {
  const state = design.workflow?.state;
  const version = design.workflow?.activeBaseline ?? design.workflow?.workingVersion ?? "";
  if (state === "delivered") return { label: version ? `${L.delivered} ${version}` : L.delivered, tone: "success" };
  if (state === "implementing") return { label: version ? `${L.implementing} ${version}` : L.implementing, tone: "info" };
  if (state === "approved") return { label: version ? `${L.approved} ${version}` : L.approved, tone: "success" };
  if (state === "in_review") return { label: L.pending, tone: "warning" };
  if (state === "revising") return { label: L.revising, tone: "info" };
  return { label: L.draft, tone: "neutral" };
}

function stripLeadingNumber(text: string): string {
  const stripped = text.replace(/^\d{1,2}[\s.、·:-]+/, "").trim();
  return stripped || text;
}

function isNearDuplicateSubtitle(stageTitle: string, boardTitle: string): boolean {
  const a = stageTitle.replace(/^\d{2}[\s.、·:-]+/, "").trim();
  const b = boardTitle.replace(/^\d{2}[\s.、·:-]+/, "").trim();
  if (!a || !b) return true;
  if (a === b || a.includes(b) || b.includes(a)) return true;
  const prefix = Math.min(a.length, b.length, 6);
  return prefix >= 4 && a.slice(0, prefix) === b.slice(0, prefix);
}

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
  ${design.reports.map(report => `<button type="button" class="nav-item nav-report" data-goto="report" data-id="${escapeHtml(report.id)}"><span class="nav-label">${escapeHtml(report.title)}</span><span class="nav-kind" data-report-kind="${escapeHtml(report.kind)}">${escapeHtml(reportKindLabels[report.kind] ?? report.kind)}</span></button>`).join("")}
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
  const frameLoading = total <= 12 ? "" : ' loading="lazy"';
  const cards = ordered.map(({ artboard, stageTitle }, index) => {
    const src = artboardSrc(artboard, design);
    const asImage = isImageArtboard(artboard, src);
    const num = `${String(index + 1).padStart(2, "0")}/${String(total).padStart(2, "0")}`;
    const displayTitle = stripLeadingNumber(artboard.title);
    const mediaHtml = asImage
      ? `<img class="deck-image" alt="${escapeHtml(artboard.title)}" src="${escapeHtml(src)}" data-board-id="${escapeHtml(artboard.id)}"${frameLoading}>`
      : `<iframe class="deck-frame" title="${escapeHtml(artboard.title)}" sandbox="allow-scripts"${frameLoading} src="${escapeHtml(src)}" data-board-id="${escapeHtml(artboard.id)}"></iframe>`;
    return `<article class="deck-card" id="deck-card-${escapeHtml(artboard.id)}" data-deck-board="${escapeHtml(artboard.id)}">
  <div class="deck-card-head">
    <span class="deck-num mono">${num}</span>
    <div class="deck-card-meta">
      <h3>${escapeHtml(displayTitle)}</h3>
      ${stageTitle ? `<span class="deck-card-sub">${escapeHtml(stageTitle)}</span>` : ""}
    </div>
    <div class="deck-card-actions">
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

function renderOverviewHtml(design: ReportDesign, groups: StageGroup[], L: ShareLabels, reportKindLabels: Record<string, string>): string {
  const overview = design.overview;
  const summary = overview?.summary ?? overview?.goal ?? design.description ?? "";
  const goal = overview?.goal ?? "";
  const audience = overview?.audience ?? "";
  const inScope = overview?.inScope?.length ? overview.inScope : overview?.goals ?? [];
  const outOfScope = overview?.outOfScope?.length ? overview.outOfScope : overview?.nonGoals ?? [];
  const cards: string[] = [];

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
      const options = decision.options.map(option => {
        const chosen = resolved && decision.chosenOptionId === option.id;
        return `<div class="decision-option${chosen ? " chosen" : ""}">
  <div class="decision-option-head"><span class="option-dot">${chosen ? "✓" : ""}</span><span class="option-label">${escapeHtml(option.label)}</span>${option.recommended ? `<span class="tag" data-i18n="recommended">${L.recommended}</span>` : ""}${chosen ? `<span class="tag tag-success" data-i18n="adopted">${L.adopted}</span>` : ""}</div>
  ${option.description ? `<div class="option-desc">${escapeHtml(option.description)}</div>` : ""}
</div>`;
      }).join("");
      const chosenLabel = resolved && decision.chosenOptionId ? decision.options.find(option => option.id === decision.chosenOptionId)?.label : undefined;
      return `<article class="panel decision-card">
  <div class="decision-head"><h3>${escapeHtml(decision.title)}</h3><span class="tag ${resolved ? "tag-success" : "tag-warning"}" data-i18n="${statusKey}">${statusLabel}</span></div>
  ${decision.context ? `<p class="muted">${escapeHtml(decision.context)}</p>` : ""}
  ${options ? `<div class="decision-options">${options}</div>` : ""}
  ${!decision.options.length && chosenLabel ? `<p class="chosen-line"><span data-i18n="chosenPrefix">${L.chosenPrefix}</span>${escapeHtml(chosenLabel)}</p>` : ""}
  ${decision.resolutionNote ? `<div class="resolution-note"><span data-i18n="conclusion">${L.conclusion}</span>${escapeHtml(decision.resolutionNote)}</div>` : ""}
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
  <div class="report-card-head"><h3>${escapeHtml(report.title)}</h3><span class="tag" data-report-kind="${escapeHtml(report.kind)}">${escapeHtml(reportKindLabels[report.kind] ?? report.kind)}</span></div>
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
  return comments.map(comment => {
    const artboard = design.artboards.find(item => item.id === comment.artboardId);
    const statusKey = comment.status === "resolved" ? "commentResolved" : comment.status === "sent" ? "commentSent" : "commentPending";
    return `<article class="comment-card">
  <div class="comment-head"><span class="comment-number mono">#${comment.number ?? "·"}</span><span class="tag ${comment.status === "resolved" ? "tag-success" : "tag-warning"}" data-i18n="${statusKey}">${L[statusKey]}</span>${artboard ? `<button type="button" class="comment-board" data-goto="board" data-id="${escapeHtml(artboard.id)}">${escapeHtml(artboard.title)}</button>` : ""}</div>
  <p class="comment-body">${escapeHtml(comment.body)}</p>
  ${comment.resolution ? `<div class="resolution-note"><span data-i18n="resolutionResult">${L.resolutionResult}</span>${escapeHtml(comment.resolution)}</div>` : ""}
</article>`;
  }).join("\n");
}

const SHARE_PAGE_CSS = `
* { box-sizing: border-box; -webkit-tap-highlight-color: transparent; }
[hidden] { display: none !important; }
html, body { margin: 0; padding: 0; width: 100%; height: 100%; }
body {
  background: var(--t-bg-canvas); color: var(--t-text-primary);
  font-family: var(--t-font-sans); font-size: var(--t-fs-body); line-height: 1.55;
  display: grid; grid-template-columns: 220px minmax(0, 1fr); grid-template-rows: 48px minmax(0, 1fr);
  overflow: hidden;
}
html.kw-embed body { grid-template-rows: 40px minmax(0, 1fr); }
body.sidebar-collapsed { grid-template-columns: 0 minmax(0, 1fr); }
button { font: inherit; color: inherit; cursor: pointer; border: 0; background: none; }
a { color: inherit; }
.mono { font-family: var(--t-font-mono); font-variant-numeric: tabular-nums; }

.topbar {
  grid-column: 1 / -1; display: flex; align-items: center; justify-content: space-between;
  gap: var(--t-sp-3); padding: 0 var(--t-sp-3); background: var(--t-bg-surface);
  border-bottom: 1px solid var(--t-border-subtle); z-index: 20; min-width: 0;
}
.top-left { display: flex; align-items: center; gap: 8px; min-width: 0; flex: 1; }
.top-right { display: flex; align-items: center; gap: 8px; flex-shrink: 0; }
html.kw-embed .standalone-only { display: none !important; }
.embed-only { display: none; }
html.kw-embed .embed-only { display: inline-flex; }
.embed-crumb { align-items: center; gap: 6px; min-width: 0; font-size: var(--t-fs-meta); color: var(--t-text-secondary); }
.embed-crumb-seq {
  display: inline-flex; align-items: center; height: 20px; padding: 0 6px; border-radius: var(--t-r-xs);
  background: var(--t-bg-subtle); color: var(--t-text-secondary); font-size: var(--t-fs-caption); font-weight: 500; flex-shrink: 0;
}
.embed-crumb-text { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 500; color: var(--t-text-primary); }
.title-wrap { display: flex; align-items: center; gap: 8px; min-width: 0; flex: 1; }
.topbar h1 { margin: 0; font-size: var(--t-fs-body); font-weight: 600; letter-spacing: -0.01em; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }

.badge, .chip, .tag {
  display: inline-flex; align-items: center; height: 20px; padding: 0 7px; border-radius: var(--t-r-pill);
  font-size: var(--t-fs-caption); font-weight: 500; white-space: nowrap; background: var(--t-bg-subtle); color: var(--t-text-secondary); flex-shrink: 0;
}
.badge.success, .tag-success { background: var(--t-ok-soft); color: var(--t-ok); }
.badge.warning, .tag-warning { background: var(--t-warn-soft); color: var(--t-warn); }
.badge.info { background: var(--t-accent-soft); color: var(--t-accent); }

.btn-sec {
  display: inline-flex; align-items: center; justify-content: center; gap: 5px; height: 30px; padding: 0 10px;
  border-radius: var(--t-r-sm); border: 1px solid var(--t-border-control); background: var(--t-bg-surface);
  color: var(--t-text-secondary); font-size: var(--t-fs-meta); font-weight: 500; text-decoration: none; white-space: nowrap;
  transition: background-color var(--t-dur-fast) var(--t-ease-out), border-color var(--t-dur-fast) var(--t-ease-out), color var(--t-dur-fast) var(--t-ease-out);
}
@media (hover: hover) { .btn-sec:hover { background: var(--t-bg-subtle); border-color: var(--t-border-strong); color: var(--t-text-primary); } }
.btn-sec:active { transform: scale(0.97); }
.btn-sec.active { background: var(--t-ink-bg); border-color: var(--t-ink-bg); color: var(--t-ink-fg); }
.btn-sec:disabled { opacity: 0.45; cursor: not-allowed; }
.icon-btn {
  display: inline-flex; align-items: center; justify-content: center; width: 30px; height: 30px;
  border-radius: var(--t-r-sm); color: var(--t-text-secondary); flex-shrink: 0;
  transition: background-color var(--t-dur-fast) var(--t-ease-out), color var(--t-dur-fast) var(--t-ease-out);
}
@media (hover: hover) { .icon-btn:hover { background: var(--t-bg-subtle); color: var(--t-text-primary); } }
.icon-btn:active { transform: scale(0.96); }
.icon-btn.active { background: var(--t-bg-subtle); color: var(--t-text-primary); }
.segmented { display: inline-flex; align-items: center; gap: 2px; padding: 2px; border-radius: var(--t-r-md); background: var(--t-bg-subtle); border: 1px solid var(--t-border-subtle); }
.seg-btn {
  display: inline-flex; align-items: center; justify-content: center; height: 26px; padding: 0 9px;
  border-radius: var(--t-r-sm); font-size: var(--t-fs-caption); font-weight: 500; color: var(--t-text-secondary); white-space: nowrap;
  transition: background-color var(--t-dur-fast) var(--t-ease-out), color var(--t-dur-fast) var(--t-ease-out);
}
@media (hover: hover) { .seg-btn:hover { color: var(--t-text-primary); } }
.seg-btn.active { background: var(--t-bg-surface); color: var(--t-text-primary); box-shadow: var(--t-shadow-sm); }

.sidebar { grid-column: 1; grid-row: 2; overflow-y: auto; overscroll-behavior: contain; background: var(--t-bg-surface); border-right: 1px solid var(--t-border-subtle); padding: 10px 8px 24px; }
.sidebar.collapsed, body.sidebar-collapsed .sidebar { display: none; }
.nav-divider { height: 1px; background: var(--t-border-subtle); margin: 8px 6px; }
.nav-stage { margin: 8px 0 0; }
.nav-stage-title { font-size: var(--t-fs-caption); font-weight: 600; color: var(--t-text-muted); padding: 4px 10px 3px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.nav-empty { font-size: var(--t-fs-caption); color: var(--t-text-muted); padding: 4px 10px; }
.nav-item {
  position: relative; display: flex; width: 100%; align-items: center; gap: 8px; text-align: start;
  padding: 6px 10px; border-radius: var(--t-r-sm); font-size: var(--t-fs-meta); font-weight: 450; color: var(--t-text-secondary);
  transition: background-color var(--t-dur-fast) var(--t-ease-out), color var(--t-dur-fast) var(--t-ease-out);
}
@media (hover: hover) { .nav-item:hover { background: var(--t-bg-canvas); color: var(--t-text-primary); } }
.nav-item.active { background: var(--t-bg-subtle); color: var(--t-text-primary); font-weight: 600; }
.nav-item.active::before { content: ""; position: absolute; left: 0; top: 5px; bottom: 5px; width: 2px; border-radius: 2px; background: var(--t-accent); }
.nav-seq { font-size: var(--t-fs-caption); color: var(--t-text-muted); flex-shrink: 0; width: 18px; }
.nav-item.active .nav-seq { color: var(--t-accent); }
.nav-label { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.nav-kind { font-size: var(--t-fs-caption); color: var(--t-text-muted); flex-shrink: 0; }

.main { grid-column: 2; grid-row: 2; overflow: hidden; position: relative; min-width: 0; }
.view { display: none; height: 100%; overflow: auto; }
.view.active { display: block; }
#view-board.active { display: flex; flex-direction: column; overflow: hidden; }

.overview-wrap { max-width: 980px; margin: 0 auto; padding: var(--t-sp-6) var(--t-sp-6) 48px; display: flex; flex-direction: column; gap: var(--t-sp-4); }
.panel { background: var(--t-bg-surface); border: 1px solid var(--t-border-subtle); border-radius: var(--t-r-lg); padding: var(--t-sp-4) var(--t-sp-5); }
.panel h2 { margin: 0 0 10px; font-size: var(--t-fs-section); font-weight: 600; }
.panel h3 { margin: 0; font-size: var(--t-fs-body); font-weight: 600; }
.muted { color: var(--t-text-secondary); font-size: var(--t-fs-meta); margin: 6px 0 0; }
.muted-inline { color: var(--t-text-muted); font-size: var(--t-fs-meta); font-weight: 500; margin-left: 4px; }
.ov-label { font-size: var(--t-fs-caption); font-weight: 600; color: var(--t-text-muted); margin-bottom: 3px; }
.ov-block { margin-bottom: 12px; }
.ov-block:last-child { margin-bottom: 0; }
.ov-block p { margin: 0; white-space: pre-wrap; max-width: 72ch; color: var(--t-text-primary); }
.ov-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: var(--t-sp-3); }
.check-list { margin: 0; padding-left: 18px; }
.check-list li { margin: 4px 0; font-size: var(--t-fs-meta); }
.muted-list li { color: var(--t-text-secondary); }
.section-title { font-size: var(--t-fs-section); font-weight: 600; margin: 8px 2px 10px; }
.decision-list, .stage-list, .report-list { display: flex; flex-direction: column; gap: 10px; }
.decision-head, .stage-card-head, .report-card-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
.decision-options { display: flex; flex-direction: column; gap: 6px; margin-top: 10px; }
.decision-option { border: 1px solid var(--t-border-subtle); border-radius: var(--t-r-md); padding: 8px 10px; background: var(--t-bg-canvas); }
.decision-option.chosen { border-color: var(--t-ok); background: var(--t-ok-soft); }
.decision-option-head { display: flex; align-items: center; gap: 7px; }
.option-dot { width: 17px; height: 17px; border-radius: 50%; border: 1px solid var(--t-border-control); display: inline-flex; align-items: center; justify-content: center; font-size: 12px; line-height: 1; background: var(--t-bg-surface); flex-shrink: 0; }
.decision-option.chosen .option-dot { background: var(--t-ok); border-color: var(--t-ok); color: #fff; }
.option-label { font-weight: 600; font-size: var(--t-fs-meta); }
.option-desc { font-size: var(--t-fs-caption); color: var(--t-text-secondary); margin: 3px 0 0 23px; }
.chosen-line { margin: 8px 0 0; font-size: var(--t-fs-meta); }
.resolution-note { margin-top: 9px; font-size: var(--t-fs-meta); padding: 8px 10px; border-left: 2px solid var(--t-accent); background: var(--t-bg-subtle); border-radius: 0 var(--t-r-sm) var(--t-r-sm) 0; white-space: pre-wrap; }
.resolution-note span { display: block; font-size: var(--t-fs-caption); font-weight: 600; color: var(--t-accent); margin-bottom: 2px; }
.board-chips { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 10px; }
.board-chip { border: 1px solid var(--t-border-control); background: var(--t-bg-surface); border-radius: var(--t-r-sm); padding: 5px 10px; font-size: var(--t-fs-caption); font-weight: 500; color: var(--t-text-primary); }
@media (hover: hover) { .board-chip:hover { border-color: var(--t-border-strong); background: var(--t-bg-subtle); } }
.report-card { text-align: start; width: 100%; }
@media (hover: hover) { .report-card:hover { border-color: var(--t-border-strong); } }
.empty-state { padding: 48px 20px; text-align: center; color: var(--t-text-muted); font-size: var(--t-fs-meta); }

.board-bar { display: flex; align-items: center; justify-content: space-between; gap: 12px; height: 36px; padding: 0 var(--t-sp-4); background: var(--t-bg-surface); border-bottom: 1px solid var(--t-border-subtle); flex-shrink: 0; }
.board-meta { min-width: 0; display: flex; align-items: center; gap: 8px; }
#board-title { font-size: var(--t-fs-meta); font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
#board-note { font-size: var(--t-fs-caption); color: var(--t-text-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 44vw; }
#board-note:empty { display: none; }
.board-nav { display: flex; align-items: center; gap: 4px; flex-shrink: 0; }
.board-nav button, .board-nav a { display: inline-flex; align-items: center; justify-content: center; height: 26px; padding: 0 8px; border-radius: var(--t-r-sm); border: 1px solid var(--t-border-control); background: var(--t-bg-surface); font-size: var(--t-fs-caption); color: var(--t-text-secondary); text-decoration: none; }
@media (hover: hover) { .board-nav button:not(:disabled):hover, .board-nav a:hover { background: var(--t-bg-subtle); color: var(--t-text-primary); } }
.board-nav button:disabled { opacity: 0.4; cursor: not-allowed; }
#board-pos { font-size: var(--t-fs-caption); color: var(--t-text-muted); min-width: 42px; text-align: center; }

.canvas-scroll { flex: 1; min-height: 0; overflow: auto; padding: var(--t-sp-4) var(--t-sp-5) var(--t-sp-6); }
.stage-wrap { min-height: 100%; display: flex; align-items: flex-start; justify-content: center; }
.stage-wrap.actual { align-items: flex-start; justify-content: flex-start; }
#frame-scale { position: relative; overflow: hidden; background: #fff; border: 1px solid var(--t-border-subtle); border-radius: var(--t-r-md); flex-shrink: 0; }
.stage-wrap.phone #frame-scale { border-radius: 24px; border: 5px solid var(--t-bg-surface); box-shadow: 0 0 0 1px var(--t-border-control); }
#stage-frame { position: absolute; top: 0; left: 0; border: 0; background: #fff; transform-origin: top left; display: block; }
#stage-image { display: block; max-width: 100%; height: auto; background: #fff; }

.deck-wrap { width: 100%; max-width: 1640px; margin: 0 auto; padding: var(--t-sp-4) var(--t-sp-5) 56px; display: flex; flex-direction: column; gap: var(--t-sp-4); }
.deck-hero { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: var(--t-sp-3); padding: var(--t-sp-3) var(--t-sp-4); background: var(--t-bg-surface); border: 1px solid var(--t-border-subtle); border-radius: var(--t-r-lg); }
.deck-hero-main { flex: 1; min-width: 220px; display: flex; flex-direction: column; gap: 3px; }
.deck-hero-title-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.deck-hero h2 { margin: 0; font-size: var(--t-fs-section); font-weight: 600; letter-spacing: -0.01em; }
.deck-hero-desc { margin: 0; font-size: var(--t-fs-meta); color: var(--t-text-secondary); line-height: 1.5; max-width: 78ch; }
.deck-card { background: var(--t-bg-surface); border: 1px solid var(--t-border-subtle); border-radius: var(--t-r-lg); overflow: visible; scroll-margin-top: 12px; transition: border-color var(--t-dur-base) var(--t-ease-out); }
.deck-card.flash { border-color: var(--t-accent); }
.deck-card-head { position: sticky; top: 0; z-index: 6; height: 36px; display: flex; align-items: center; gap: 8px; padding: 0 10px 0 12px; border-bottom: 1px solid var(--t-border-subtle); border-radius: 11px 11px 0 0; background: var(--t-bg-surface); transform: translateZ(0); }
.deck-num { display: inline-flex; align-items: center; height: 20px; padding: 0 6px; border-radius: var(--t-r-xs); background: var(--t-bg-subtle); color: var(--t-text-secondary); font-size: var(--t-fs-caption); font-weight: 600; flex-shrink: 0; }
.deck-card-meta { flex: 1; min-width: 0; display: flex; align-items: baseline; gap: 8px; }
.deck-card-meta h3 { margin: 0; font-size: var(--t-fs-meta); font-weight: 600; color: var(--t-text-primary); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.deck-card-sub { font-size: var(--t-fs-caption); color: var(--t-text-muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.deck-card-actions { display: flex; align-items: center; gap: 2px; flex-shrink: 0; }
.card-icon-btn { display: inline-flex; align-items: center; justify-content: center; width: 28px; height: 28px; border-radius: var(--t-r-sm); color: var(--t-text-muted); text-decoration: none; transition: background-color var(--t-dur-fast) var(--t-ease-out), color var(--t-dur-fast) var(--t-ease-out); }
@media (hover: hover) { .card-icon-btn:hover { background: var(--t-bg-subtle); color: var(--t-text-primary); } }
.card-icon-btn.copied { color: var(--t-ok); background: var(--t-ok-soft); }
.deck-stage-wrap { width: 100%; display: flex; justify-content: center; align-items: flex-start; overflow-x: hidden; background: #fff; border-radius: 0 0 11px 11px; contain: layout style; }
.deck-stage-wrap.actual { overflow-x: auto; justify-content: flex-start; }
.deck-stage-wrap.phone { padding: 20px 12px; background: var(--t-bg-canvas); }
.deck-frame-scale { position: relative; overflow: hidden; flex-shrink: 0; background: #fff; }
.deck-stage-wrap.phone .deck-frame-scale { border-radius: 24px; border: 5px solid var(--t-bg-surface); box-shadow: 0 0 0 1px var(--t-border-control); }
.deck-frame { position: absolute; top: 0; left: 0; border: 0; background: #fff; transform-origin: top left; display: block; }
.deck-image { display: block; width: 100%; height: auto; max-width: 100%; background: #fff; }
.deck-stage-wrap.phone .deck-image { border-radius: 18px; }
.deck-top-btn { position: fixed; right: 18px; bottom: 18px; z-index: 25; display: inline-flex; align-items: center; gap: 4px; height: 32px; padding: 0 11px; border-radius: var(--t-r-pill); border: 1px solid var(--t-border-control); background: var(--t-bg-surface); box-shadow: var(--t-shadow-overlay); font-size: var(--t-fs-caption); font-weight: 500; color: var(--t-text-primary); transform: translateZ(0); }
@media (hover: hover) { .deck-top-btn:hover { border-color: var(--t-border-strong); background: var(--t-bg-subtle); } }

.report-wrap { max-width: 820px; margin: 0 auto; padding: var(--t-sp-5) var(--t-sp-6) 48px; }
.prose { background: var(--t-bg-surface); border: 1px solid var(--t-border-subtle); border-radius: var(--t-r-lg); padding: 22px 26px; line-height: 1.7; }
.prose h1, .prose h2, .prose h3, .prose h4 { line-height: 1.3; margin: 1.15em 0 .5em; }
.prose h1:first-child, .prose h2:first-child { margin-top: 0; }
.prose h1 { font-size: var(--t-fs-page); } .prose h2 { font-size: var(--t-fs-section); } .prose h3 { font-size: var(--t-fs-body); }
.prose p { margin: .6em 0; white-space: pre-wrap; max-width: 72ch; }
.prose a { color: var(--t-accent); text-decoration: underline; text-underline-offset: 2px; }
.prose del { color: var(--t-text-muted); }
.prose ul, .prose ol { padding-left: 22px; }
.prose code { font-family: var(--t-font-mono); font-size: var(--t-fs-caption); background: var(--t-bg-subtle); border-radius: var(--t-r-xs); padding: 1px 5px; }
.prose pre { background: var(--t-bg-canvas); border: 1px solid var(--t-border-subtle); border-radius: var(--t-r-md); padding: 12px 14px; overflow: auto; }
.prose pre code { background: transparent; padding: 0; }
.prose blockquote { margin: .7em 0; padding: 4px 12px; border-left: 2px solid var(--t-accent); color: var(--t-text-secondary); }
.prose hr { border: 0; border-top: 1px solid var(--t-border-subtle); margin: 1.2em 0; }
.prose table { border-collapse: collapse; width: 100%; margin: .8em 0; font-size: var(--t-fs-meta); }
.prose th, .prose td { border-bottom: 1px solid var(--t-border-subtle); padding: 7px 9px; text-align: start; vertical-align: top; }
.prose th { font-weight: 600; color: var(--t-text-secondary); }
.report-html-frame { width: 100%; min-height: 70vh; border: 1px solid var(--t-border-subtle); border-radius: var(--t-r-lg); background: #fff; }
.compare-wrap { display: flex; flex-direction: column; gap: 12px; }
.compare-head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.compare-check { display: flex; align-items: flex-start; gap: 8px; padding: 7px 0; border-bottom: 1px solid var(--t-border-subtle); }
.compare-check:last-child { border-bottom: 0; }
.compare-mark { font-weight: 700; }

.comments-drawer { position: fixed; top: 48px; right: 0; bottom: 0; width: min(340px, 92vw); background: var(--t-bg-surface); border-left: 1px solid var(--t-border-subtle); box-shadow: var(--t-shadow-overlay); z-index: 40; display: flex; flex-direction: column; }
html.kw-embed .comments-drawer { top: 40px; }
.comments-drawer[hidden] { display: none; }
.drawer-head { display: flex; align-items: center; justify-content: space-between; padding: 10px 14px; border-bottom: 1px solid var(--t-border-subtle); font-size: var(--t-fs-meta); font-weight: 600; }
.drawer-body { padding: 12px 14px 24px; overflow-y: auto; overscroll-behavior: contain; display: flex; flex-direction: column; gap: 8px; }
.comment-card { border: 1px solid var(--t-border-subtle); border-radius: var(--t-r-md); padding: 10px 12px; background: var(--t-bg-canvas); }
.comment-head { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; margin-bottom: 6px; }
.comment-number { font-weight: 600; font-size: var(--t-fs-caption); color: var(--t-text-secondary); }
.comment-board { color: var(--t-accent); font-size: var(--t-fs-caption); font-weight: 500; text-decoration: underline; text-underline-offset: 2px; }
.comment-body { margin: 0; white-space: pre-wrap; font-size: var(--t-fs-meta); color: var(--t-text-primary); }

.mobile-bar, .mobile-drawer { display: none; }

body[data-view="demo"], body[data-view="spatial"][data-spatial-immersive="true"] { display: block !important; overflow: hidden; }
body[data-view="demo"] .topbar, body[data-view="demo"] .sidebar, body[data-view="demo"] .mobile-bar, body[data-view="demo"] .comments-drawer,
body[data-view="spatial"][data-spatial-immersive="true"] .topbar, body[data-view="spatial"][data-spatial-immersive="true"] .sidebar, body[data-view="spatial"][data-spatial-immersive="true"] .mobile-bar, body[data-view="spatial"][data-spatial-immersive="true"] .comments-drawer { display: none !important; }
body[data-view="demo"] .main, body[data-view="spatial"][data-spatial-immersive="true"] .main { position: fixed; inset: 0; width: 100%; height: 100%; overflow: hidden; background: var(--t-bg-canvas); }
#view-demo, #view-spatial { position: relative; width: 100%; height: 100%; overflow: hidden; }
.spatial-stage { position: relative; width: 100%; height: 100%; overflow: hidden; background-color: var(--t-bg-canvas); background-image: radial-gradient(color-mix(in srgb, var(--t-text-muted) 22%, transparent) 1px, transparent 1px); background-size: 24px 24px; cursor: grab; touch-action: none; }
.spatial-stage.is-dragging { cursor: grabbing; }
.spatial-world { position: absolute; left: 0; top: 0; transform-origin: 0 0; }
.spatial-world.is-dragging iframe { pointer-events: none; }
.spatial-edges { position: absolute; left: 0; top: 0; width: 1px; height: 1px; overflow: visible; pointer-events: none; z-index: 0; }
.spatial-edge, .dc-edge { pointer-events: auto; cursor: pointer; }
.spatial-edge-draw, .dc-edge-draw { animation: sp-edge-flow 460ms cubic-bezier(0.2, 0, 0, 1) forwards; }
@keyframes sp-edge-flow { from { stroke-dashoffset: var(--dc-edge-len, var(--sp-edge-len, 300)); } to { stroke-dashoffset: 0; } }
.spatial-node { position: absolute; border-radius: 12px; background: #fff; border: 1px solid var(--t-border-subtle); box-shadow: 0 10px 28px rgba(15, 23, 42, 0.1); transition: opacity 280ms cubic-bezier(0.2, 0, 0, 1), filter 280ms cubic-bezier(0.2, 0, 0, 1); }
.spatial-node.is-hidden { opacity: 0.14; filter: grayscale(65%); pointer-events: none; }
.spatial-node.is-active { outline: 3px solid var(--t-accent); outline-offset: 6px; }
.spatial-node-label { position: absolute; left: 0; bottom: calc(100% + 10px); transform-origin: left bottom; font: 600 13px/1.2 var(--t-font-sans); color: var(--t-text-primary); white-space: nowrap; display: inline-flex; align-items: center; gap: 6px; padding: 4px 10px; border-radius: 999px; background: var(--t-bg-surface); border: 1px solid var(--t-border-subtle); box-shadow: 0 2px 8px rgba(15, 23, 42, 0.08); cursor: pointer; }
.spatial-node iframe, .spatial-node img.spatial-node-img { width: 100%; height: 100%; border: 0; display: block; border-radius: 11px; background: #fff; }
.spatial-node img.spatial-node-img { object-fit: contain; }
.spatial-bar-wrap { position: fixed; bottom: 14px; left: 0; right: 0; display: flex; justify-content: center; pointer-events: none; z-index: 62; padding: 0 12px; }
.ink-overlay { position: fixed; inset: 0; width: 100%; height: 100%; pointer-events: none; z-index: 55; touch-action: none; }
.ink-dot { width: 15px; height: 15px; border-radius: 999px; border: 2px solid transparent; padding: 0; cursor: pointer; }
.ink-dot.active { border-color: var(--t-text-primary); transform: scale(1.15); }
@media (prefers-reduced-motion: reduce) {
  .spatial-edge-draw, .dc-edge-draw { animation: none; stroke-dashoffset: 0; }
  .spatial-node { transition: none; }
}
.demo-stage { width: 100%; height: 100%; display: flex; align-items: stretch; justify-content: center; }
.demo-stage.is-phone { align-items: center; padding: 16px; background: var(--t-bg-canvas); }
.demo-frame-wrap { width: 100%; height: 100%; background: #fff; overflow: hidden; }
.demo-stage.is-phone .demo-frame-wrap { width: 390px; max-width: 100%; height: min(844px, 100%); border-radius: 24px; border: 1px solid var(--t-border-subtle); box-shadow: 0 20px 52px rgba(15, 23, 42, 0.24); }
#demo-frame { width: 100%; height: 100%; border: 0; display: block; background: #fff; }
#demo-image { width: 100%; height: 100%; object-fit: contain; display: block; background: #fff; }
.demo-capsule-wrap { position: fixed; bottom: 14px; left: 0; right: 0; display: flex; justify-content: center; pointer-events: none; z-index: 60; padding: 0 12px; }
.demo-capsule { pointer-events: auto; display: inline-flex; flex-wrap: wrap; align-items: center; justify-content: center; gap: 4px; padding: 5px 8px; border-radius: 14px; border: 1px solid var(--t-border-control); background: var(--t-bg-surface); box-shadow: var(--t-shadow-overlay); }
.demo-capsule[hidden] { display: none; }
.demo-btn { display: inline-flex; align-items: center; gap: 4px; height: 28px; padding: 0 8px; border-radius: 7px; border: 1px solid transparent; background: transparent; color: var(--t-text-primary); font: 500 12px/1 var(--t-font-sans); cursor: pointer; }
.demo-btn:hover { background: var(--t-bg-subtle); }
.demo-btn.active { border-color: var(--t-accent); background: var(--t-accent-soft); color: var(--t-accent); font-weight: 600; }
.demo-btn:disabled { opacity: 0.38; cursor: default; }
.demo-sep { width: 1px; height: 16px; background: var(--t-border-subtle); margin: 0 2px; }
.demo-select { height: 28px; max-width: 160px; border-radius: 7px; border: 1px solid var(--t-border-subtle); background: var(--t-bg-canvas); color: var(--t-text-primary); font: 600 12px/1 var(--t-font-sans); padding: 0 6px; }

@media (max-width: 899px) {
  body { display: flex; flex-direction: column; height: 100%; overflow: hidden; }
  .topbar { height: auto; min-height: 44px; padding: 8px 12px; gap: 8px; flex-wrap: wrap; flex-shrink: 0; }
  .top-left { flex: 1 1 100%; min-width: 0; justify-content: space-between; }
  .top-right { flex: 1 1 100%; justify-content: space-between; }
  html.kw-embed .topbar { min-height: 40px; padding: 4px 10px; flex-wrap: nowrap; }
  html.kw-embed .top-left { display: none; }
  html.kw-embed .top-right { flex: 1 1 auto; justify-content: space-between; }
  .sidebar { display: none !important; }
  .main { flex: 1; min-height: 0; height: auto; }
  .hide-mobile { display: none !important; }
  .overview-wrap, .report-wrap { padding: 14px 12px 64px; }
  .deck-wrap { padding: 10px 10px 64px; gap: 10px; }
  .deck-hero { padding: 12px; flex-direction: column; align-items: stretch; gap: 8px; }
  .deck-hero .btn-sec { align-self: flex-start; }
  .deck-card-sub { display: none; }
  .canvas-scroll { padding: 10px 10px 64px; }
  .board-bar { padding: 0 10px; }
  #board-note { display: none; }
  .board-nav .nav-step-btn, .board-nav #board-pos { display: none; }
  .mobile-bar {
    display: flex; position: fixed; left: 16px; right: 16px; bottom: max(10px, calc(env(safe-area-inset-bottom, 0px) - 6px));
    padding: 5px 8px; align-items: center; justify-content: space-between; gap: 6px; border-radius: 9999px;
    background: linear-gradient(180deg, rgba(255, 255, 255, 0.84) 0%, rgba(255, 255, 255, 0.70) 100%);
    -webkit-backdrop-filter: saturate(200%) blur(24px); backdrop-filter: saturate(200%) blur(24px);
    border: 1px solid rgba(255, 255, 255, 0.88);
    box-shadow: 0 10px 30px rgba(15, 23, 42, 0.12), 0 2px 8px rgba(15, 23, 42, 0.05), inset 0 1px 0.5px rgba(255, 255, 255, 0.95);
    z-index: 30;
  }
  .mobile-bar button { display: inline-flex; align-items: center; justify-content: center; gap: 4px; min-height: 38px; padding: 0 12px; border: 0; border-radius: 9999px; background: transparent; font-size: var(--t-fs-meta); font-weight: 600; color: var(--t-text-primary); white-space: nowrap; }
  .mobile-bar button:active:not(:disabled) { background: var(--t-bg-subtle); color: var(--t-text-primary); }
  .mobile-bar button:disabled { opacity: 0.35; cursor: not-allowed; }
  #m-dir { min-height: 30px; padding: 0 14px; border-radius: var(--t-r-pill); background: var(--t-bg-subtle); color: var(--t-text-primary); font-weight: 600; }
  .mobile-drawer { display: block; position: fixed; left: 0; right: 0; bottom: calc(44px + max(4px, calc(env(safe-area-inset-bottom, 0px) * 0.45))); max-height: 66vh; overflow-y: auto; overscroll-behavior: contain; background: var(--t-bg-surface); border-top: 1px solid var(--t-border-subtle); border-radius: 14px 14px 0 0; box-shadow: var(--t-shadow-overlay); z-index: 35; padding: 8px 10px 14px; }
  .mobile-drawer[hidden] { display: none; }
  .mobile-drawer-head { display: flex; align-items: center; justify-content: space-between; padding: 6px 8px 8px; font-size: var(--t-fs-meta); font-weight: 600; }
  .comments-drawer { top: 44px; width: 100%; border-left: 0; }
  html.kw-embed .comments-drawer { top: 40px; }
  .deck-top-btn { right: 12px; bottom: calc(54px + max(4px, calc(env(safe-area-inset-bottom, 0px) * 0.45))); }
}
`;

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
    var demoFrame = rt.getDemoFrame();
    var stageFrame = rt.getStageFrame();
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

  rt.bindKeyHandler(handleKey);
  rt.bootInitialRoute();
})();`;

export function renderDesignShareHtml(snapshot: ExportSnapshot, design: ReportDesign, options?: DesignShareRenderOptions): string {
  const lang: ShareHtmlLang = options?.lang === "en" ? "en" : "zh-CN";
  const L = lang === "en" ? LABELS_EN : LABELS_ZH;
  const reportKindLabels = REPORT_KIND_LABELS[lang];
  const groups = normalizeGroups(design, L);
  const allBoards = groups.flatMap(group => group.artboards);
  const status = statusOf(design, L);
  const title = design.title || snapshot.title;
  const nav = renderNavGroup(groups, design, L, reportKindLabels);
  const commentsCount = design.comments?.length ?? 0;
  const firstBoard = allBoards[0];
  const firstSrc = firstBoard ? artboardSrc(firstBoard, design) : "";
  const firstIsImage = firstBoard ? isImageArtboard(firstBoard, firstSrc) : false;
  const shareData = {
    title,
    lang,
    statusState: design.workflow?.state ?? "drafting",
    statusVersion: design.workflow?.activeBaseline ?? design.workflow?.workingVersion ?? "",
    statusLabel: status.label,
    statusTone: status.tone,
    labels: { "zh-CN": LABELS_ZH, en: LABELS_EN },
    reportKindLabels: REPORT_KIND_LABELS,
    boards: allBoards.map(artboard => {
      const src = artboardSrc(artboard, design);
      return {
        id: artboard.id,
        file: artboard.file,
        title: artboard.title,
        displayTitle: stripLeadingNumber(artboard.title),
        src,
        isImage: isImageArtboard(artboard, src),
        width: artboard.width && artboard.width > 0 ? artboard.width : 1440,
        height: artboard.height && artboard.height > 0 ? artboard.height : undefined,
        note: artboard.note ?? "",
        kind: artboard.kind ?? "html",
        ...(typeof artboard.x === "number" ? { x: artboard.x } : {}),
        ...(typeof artboard.y === "number" ? { y: artboard.y } : {}),
      };
    }),
    connections: design.connections ?? [],
    storyOrder: design.storyOrder ?? [],
    reports: (design.reports ?? []).map(report => ({
      id: report.id,
      title: report.title,
      kind: report.kind,
      format: report.format,
      content: report.content,
    })),
  };

  const safeRuntimeSource = SHARE_RUNTIME_SOURCE.replace(/<\/script/gi, "<\\/script");

  return `<!doctype html>
<html lang="${lang}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="color-scheme" content="light">
<meta name="theme-color" content="#ffffff">
<script>(function(){try{if(window.self!==window.top)document.documentElement.classList.add("kw-embed");}catch(e){document.documentElement.classList.add("kw-embed");}})();</script>
<title>${escapeHtml(snapshot.title)}</title>
<style>
${PRECISION_TOKENS_CSS}
${SHARE_PAGE_CSS}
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
      <span id="status-badge" class="badge ${status.tone}" data-status-badge>${escapeHtml(status.label)}</span>
    </div>
    <div class="embed-only embed-crumb">
      <span class="embed-crumb-seq mono" id="embed-seq">${allBoards.length ? `01/${String(allBoards.length).padStart(2, "0")}` : "00"}</span>
      <span class="embed-crumb-text" id="embed-label">${escapeHtml(firstBoard ? stripLeadingNumber(firstBoard.title) : L.navOverview)}</span>
      <span class="badge ${status.tone}" data-status-badge>${escapeHtml(status.label)}</span>
    </div>
  </div>

  <div class="top-right">
    <div class="segmented" role="tablist" data-i18n-aria="viewModeLabel" aria-label="${L.viewModeLabel}">
      <button type="button" class="seg-btn" id="mode-overview" role="tab" data-goto="overview" data-i18n="modeOverview" data-i18n-title="modeOverview" data-i18n-title-suffix=" (1)" title="${L.modeOverview} (1)">${L.modeOverview}</button>
      ${allBoards.length ? `<button type="button" class="seg-btn active" id="mode-deck" role="tab" data-goto="deck" data-i18n="modeDeck" data-i18n-title="modeDeck" data-i18n-title-suffix=" (2)" title="${L.modeDeck} (2)">${L.modeDeck}</button><button type="button" class="seg-btn" id="mode-single" role="tab" data-goto="single" data-i18n="modeSingle" data-i18n-title="modeSingle" data-i18n-title-suffix=" (3)" title="${L.modeSingle} (3)">${L.modeSingle}</button><button type="button" class="seg-btn" id="mode-demo" role="tab" data-goto="demo" data-i18n="modeDemo" data-i18n-title="modeDemo" data-i18n-title-suffix=" (4)" title="${L.modeDemo} (4)">${L.modeDemo}</button><button type="button" class="seg-btn" id="mode-spatial" role="tab" data-goto="spatial" data-i18n="modeSpatial" data-i18n-title="modeSpatial" data-i18n-title-suffix=" (5)" title="${L.modeSpatial} (5)">${L.modeSpatial}</button>` : ""}
    </div>
    ${allBoards.length ? `<div id="zoom-controls" class="segmented hide-mobile" role="group" data-i18n-aria="zoomModeLabel" aria-label="${L.zoomModeLabel}">
      <button type="button" class="seg-btn active" id="zoom-fit" data-zoom="fit" data-i18n="zoomFit" data-i18n-title="zoomFit" data-i18n-title-suffix=" (f)" title="${L.zoomFit} (f)">${L.zoomFit}</button>
      <button type="button" class="seg-btn" id="zoom-actual" data-zoom="actual" data-i18n="zoomActual" data-i18n-title="zoomActual" data-i18n-title-suffix=" (f)" title="${L.zoomActual} (f)">${L.zoomActual}</button>
    </div>` : ""}
    ${commentsCount ? `<button type="button" class="btn-sec" id="comments-toggle" data-i18n-title="comments" data-i18n-title-suffix=" (c)" title="${L.comments} (c)"><span data-i18n="comments">${L.comments}</span> <span class="mono">${commentsCount}</span></button>` : ""}
    <button type="button" class="btn-sec" id="lang-toggle" title="${L.langSwitchTitle}" aria-label="${L.langSwitchTitle}">${L.langSwitch}</button>
  </div>
</header>

<aside class="sidebar" id="sidebar">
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
    <div class="overview-wrap">${renderOverviewHtml(design, groups, L, reportKindLabels)}</div>
  </section>

  <section class="view" id="view-board" data-view="board">
    <div class="board-bar">
      <div class="board-meta"><span id="board-title"></span><span id="board-note"></span></div>
      <div class="board-nav">
        <button type="button" class="nav-step-btn" id="prev-board" data-i18n="prevPage" data-i18n-prefix="‹ " data-i18n-aria="prevPage" aria-label="${L.prevPage}">‹ ${L.prevPage}</button>
        <span id="board-pos" class="mono"></span>
        <button type="button" class="nav-step-btn" id="next-board" data-i18n="nextPage" data-i18n-suffix=" ›" data-i18n-aria="nextPage" aria-label="${L.nextPage}">${L.nextPage} ›</button>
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
        <span class="demo-sep"></span>
        <button type="button" class="demo-btn active" id="demo-vp-desk" data-i18n="demoDesktop">${L.demoDesktop}</button>
        <button type="button" class="demo-btn" id="demo-vp-mob" data-i18n="demoMobile">${L.demoMobile}</button>
        <span class="demo-sep"></span>
        <button type="button" class="demo-btn active" data-demo-speed="1">1×</button>
        <button type="button" class="demo-btn" data-demo-speed="0.25">0.25×</button>
        <button type="button" class="demo-btn" data-demo-speed="0.1">0.1×</button>
        <button type="button" class="demo-btn" id="demo-replay" data-i18n="demoReplay">${L.demoReplay}</button>
        <button type="button" class="demo-btn" id="demo-reduced" data-i18n="demoReduced">${L.demoReduced}</button>
        <span class="demo-sep"></span>
        <button type="button" class="demo-btn" data-ink-toggle="laser" data-i18n="inkLaser">${L.inkLaser}</button>
        <button type="button" class="demo-btn" data-ink-toggle="pen" data-i18n="inkPen">${L.inkPen}</button>
        <button type="button" class="demo-btn" data-ink-clear data-i18n="inkClear" hidden>${L.inkClear}</button>
        <span class="demo-sep"></span>
        <button type="button" class="demo-btn" id="demo-reset" data-i18n="demoReset">${L.demoReset}</button>
        <button type="button" class="demo-btn" id="demo-copy" data-i18n="demoCopy">${L.demoCopy}</button>
        <button type="button" class="demo-btn" id="demo-collapse" title="▾">▾</button>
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

${commentsCount ? `<aside class="comments-drawer" id="comments-drawer" hidden>
  <div class="drawer-head"><span><span data-i18n="comments">${L.comments}</span> <span class="mono muted-inline">${commentsCount}</span></span><button type="button" class="icon-btn" id="comments-close" data-i18n-aria="closeComments" aria-label="${L.closeComments}">×</button></div>
  <div class="drawer-body">${renderCommentsHtml(design, L)}</div>
</aside>` : ""}

<div class="mobile-drawer" id="mobile-drawer" hidden>
  <div class="mobile-drawer-head"><span data-i18n="directory">${L.directory}</span><button type="button" class="icon-btn" id="mobile-drawer-close" data-i18n-aria="closeDirectory" aria-label="${L.closeDirectory}">×</button></div>
  <nav data-i18n-aria="directoryLabel" aria-label="${L.directoryLabel}">${nav}</nav>
</div>

<footer class="mobile-bar">
  <button type="button" id="m-prev" data-i18n-aria="prevPage" aria-label="${L.prevPage}"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m15 18-6-6 6-6"/></svg><span data-i18n="prevPage">${L.prevPage}</span></button>
  <button type="button" id="m-dir">${L.dirDown}</button>
  <button type="button" id="m-next" data-i18n-aria="nextPage" aria-label="${L.nextPage}"><span data-i18n="nextPage">${L.nextPage}</span><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 18 6-6-6-6"/></svg></button>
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
