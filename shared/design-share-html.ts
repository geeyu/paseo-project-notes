import type { ExportSnapshot, ReportArtboard, ReportDesign, ReportStage } from "./report";
import { escapeHtml, safeJsonForScript } from "./html-utils";
import { PRECISION_TOKENS_CSS } from "./precision-tokens";

/**
 * The single-design share workbench: a read-only, offline, self-contained reader built on the
 * Obsidian & Porcelain precision design system — overview, collapsible outline, continuous
 * presentation deck, single-artboard inspection, attached reports and comments.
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

/**
 * Synchronous head bootstrap injected BEFORE any artboard `<script>` in exported bundles:
 * - Reads parent-seeded `window.name` (`dcShare:{mode,state,motion}`) synchronously so opaque-origin
 *   sandboxed iframes share cross-board `window.__dcState` with ZERO boot race condition.
 * - Wraps `window.matchMedia` so `(prefers-reduced-motion: reduce)` can be simulated live in Demo Mode.
 */
const DESIGN_SHARE_BOOT_SCRIPT = [
  "/*design-share-boot/1*/",
  "(function(){",
  "var M='design-share/1',seed={};",
  "try{var h=typeof location==='object'&&typeof location.hash==='string'?location.hash:'';if(h.indexOf('#dcShare=')===0){seed=JSON.parse(decodeURIComponent(h.slice(9)))||{};}else if(typeof window.name==='string'&&window.name.indexOf('dcShare:')===0){seed=JSON.parse(window.name.slice(8))||{};}}catch(e){seed={};}",
  "window.__DC_SHARE_MODE__=seed.mode||'review';",
  "var store=seed.state&&typeof seed.state==='object'&&!Array.isArray(seed.state)?seed.state:{};",
  "var subs=[];",
  "function clone(v){try{return JSON.parse(JSON.stringify(v));}catch(e){return v;}}",
  "function emit(){try{window.parent&&window.parent!==window&&window.parent.postMessage({mark:M,type:'dc-state-update',state:clone(store)},'*');}catch(e){}}",
  "function notify(){var snap=clone(store);for(var i=0;i<subs.length;i+=1){try{subs[i](snap);}catch(e){}}}",
  "window.__dcState={",
  "get:function(k,fb){return Object.prototype.hasOwnProperty.call(store,k)?clone(store[k]):fb;},",
  "set:function(k,v){if(typeof k!=='string'||!k)return;store[k]=clone(v);notify();emit();},",
  "patch:function(obj){if(!obj||typeof obj!=='object')return;var ks=Object.keys(obj);for(var i=0;i<ks.length;i+=1){store[ks[i]]=clone(obj[ks[i]]);}notify();emit();},",
  "remove:function(k){if(Object.prototype.hasOwnProperty.call(store,k)){delete store[k];notify();emit();}},",
  "reset:function(){store={};notify();emit();},",
  "all:function(){return clone(store);},",
  "subscribe:function(fn){if(typeof fn!=='function')return function(){};subs.push(fn);return function(){var idx=subs.indexOf(fn);if(idx>=0)subs.splice(idx,1);};},",
  "__applyHost:function(next){if(!next||typeof next!=='object'||Array.isArray(next))return;store=clone(next);notify();}",
  "};",
  "var m=seed.motion&&typeof seed.motion==='object'?seed.motion:{};",
  "window.__DC_SHARE_MOTION__={speed:typeof m.speed==='number'&&m.speed>0?m.speed:1,reduced:m.reduced===true};",
  "var origMM=typeof window.matchMedia==='function'?window.matchMedia.bind(window):null;",
  "var reducedFlag=window.__DC_SHARE_MOTION__.reduced===true,reducedList=[];",
  "function isRed(q){return /prefers-reduced-motion\\s*:\\s*reduce/i.test(String(q||''));}",
  "if(origMM){window.matchMedia=function(q){var mql=origMM(q);if(!isRed(q))return mql;var ls=[];var proxy={media:mql.media,get matches(){return reducedFlag||mql.matches;},onchange:null,addEventListener:function(t,fn){if(t==='change'&&typeof fn==='function')ls.push(fn);},removeEventListener:function(t,fn){var i=ls.indexOf(fn);if(i>=0)ls.splice(i,1);},addListener:function(fn){if(typeof fn==='function')ls.push(fn);},removeListener:function(fn){var i=ls.indexOf(fn);if(i>=0)ls.splice(i,1);},dispatchEvent:function(){return true;}};reducedList.push({proxy:proxy,listeners:ls});return proxy;};}",
  "window.__dcSetReducedMotion=function(next){var prev=reducedFlag;reducedFlag=Boolean(next);if(prev===reducedFlag)return;for(var i=0;i<reducedList.length;i+=1){var en=reducedList[i],ev={matches:en.proxy.matches,media:en.proxy.media};if(typeof en.proxy.onchange==='function'){try{en.proxy.onchange(ev);}catch(e){}}for(var j=0;j<en.listeners.length;j+=1){try{en.listeners[j](ev);}catch(e){}}}};",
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
  "document.addEventListener('keydown',function(ev){if(isDemo&&ev.key==='Escape'){try{window.parent.postMessage({mark:M,type:'demo-exit'},'*');}catch(e){}return;}if(ev.key!=='ArrowLeft'&&ev.key!=='ArrowRight')return;var tag=(ev.target&&ev.target.tagName)||'';if(tag==='INPUT'||tag==='TEXTAREA'||tag==='SELECT')return;try{window.parent.postMessage({mark:M,type:'nav',delta:ev.key==='ArrowRight'?1:-1},'*');}catch(e){}});",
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

// Labels inside the offline share page support both zh-CN (default) and en.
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
  if (state === "approved") {
    return { label: version ? `${L.approved} ${version}` : L.approved, tone: "success" };
  }
  if (state === "in_review") return { label: L.pending, tone: "warning" };
  if (state === "revising") return { label: L.revising, tone: "info" };
  return { label: L.draft, tone: "neutral" };
}

function stripLeadingNumber(text: string): string {
  const stripped = text.replace(/^\d{1,2}[\s.、·:-]+/, "").trim();
  return stripped || text;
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
      : `<div class="nav-empty">${L.navEmpty}</div>`;
    return `<div class="nav-stage">
  ${singleNearDup ? "" : `<div class="nav-stage-title">${escapeHtml(stageTitle)}</div>`}
  ${boards}
</div>`;
  }).join("\n");
  const reports = design.reports?.length
    ? `<div class="nav-stage">
  <div class="nav-stage-title">${L.attachedReports}</div>
  ${design.reports.map(report => `<button type="button" class="nav-item nav-report" data-goto="report" data-id="${escapeHtml(report.id)}"><span class="nav-label">${escapeHtml(report.title)}</span><span class="nav-kind">${escapeHtml(reportKindLabels[report.kind] ?? report.kind)}</span></button>`).join("")}
</div>`
    : "";
  return `<button type="button" class="nav-item nav-overview" data-goto="overview"><span class="nav-seq mono">00</span><span class="nav-label">${L.navOverview}</span></button>
<div class="nav-divider" aria-hidden="true"></div>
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
    <div class="deck-hero-title-row"><h2>${escapeHtml(design.title || L.stageFallback)}</h2><span class="chip mono">${total}${L.deckCountSuffix}</span></div>
    ${summary ? `<p class="deck-hero-desc">${escapeHtml(summary)}</p>` : ""}
  </div>
  ${hasOverview ? `<button type="button" class="btn-sec" data-goto="overview">${L.deckViewOverview}</button>` : ""}
</header>`
    : "";
  if (!total) return `${hero}<div class="empty-state">${L.emptyOverview}</div>`;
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
      <button type="button" class="card-icon-btn" data-copy-board="${escapeHtml(artboard.id)}" title="${L.deckCopyLink}" aria-label="${L.deckCopyLink}">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg>
      </button>
      <button type="button" class="card-icon-btn" data-single-board="${escapeHtml(artboard.id)}" title="${L.deckOpenSingle}" aria-label="${L.deckOpenSingle}">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="15 3 21 3 21 9"/><polyline points="9 21 3 21 3 15"/><line x1="21" x2="14" y1="3" y2="10"/><line x1="3" x2="10" y1="21" y2="14"/></svg>
      </button>
      <a class="card-icon-btn" href="${escapeHtml(src)}" target="_blank" rel="noopener" title="${L.openNewWindow}" aria-label="${L.openNewWindow}">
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
    if (goal) parts.push(`<div class="ov-block"><div class="ov-label">${L.overviewGoal}</div><p>${escapeHtml(goal)}</p></div>`);
    if (summary && summary !== goal) parts.push(`<div class="ov-block"><div class="ov-label">${L.overviewSummary}</div><p>${escapeHtml(summary)}</p></div>`);
    if (audience) parts.push(`<div class="ov-block"><div class="ov-label">${L.overviewAudience}</div><p>${escapeHtml(audience)}</p></div>`);
    cards.push(`<article class="panel ov-wide"><h2>${L.overviewGoalSummary}</h2>${parts.join("")}</article>`);
  }
  if (inScope.length || outOfScope.length) {
    cards.push(`<div class="ov-grid">
  ${inScope.length ? `<article class="panel"><h2>${L.scope}</h2><ul class="check-list">${inScope.map(item => `<li>${escapeHtml(item)}</li>`).join("")}</ul></article>` : ""}
  ${outOfScope.length ? `<article class="panel"><h2>${L.outOfScope}</h2><ul class="check-list muted-list">${outOfScope.map(item => `<li>${escapeHtml(item)}</li>`).join("")}</ul></article>` : ""}
</div>`);
  }
  const decisions = design.workflow?.decisions ?? [];
  if (decisions.length) {
    const decisionCards = decisions.map(decision => {
      const resolved = decision.status !== "open";
      const statusLabel = decision.status === "converged"
        ? L.converged
        : decision.status === "dropped"
          ? L.dropped
          : decision.status === "resolved"
            ? L.decided
            : L.pendingDecision;
      const options = decision.options.map(option => {
        const chosen = resolved && decision.chosenOptionId === option.id;
        return `<div class="decision-option${chosen ? " chosen" : ""}">
  <div class="decision-option-head"><span class="option-dot">${chosen ? "✓" : ""}</span><span class="option-label">${escapeHtml(option.label)}</span>${option.recommended ? `<span class="tag">${L.recommended}</span>` : ""}${chosen ? `<span class="tag tag-success">${L.adopted}</span>` : ""}</div>
  ${option.description ? `<div class="option-desc">${escapeHtml(option.description)}</div>` : ""}
</div>`;
      }).join("");
      const chosenLabel = resolved && decision.chosenOptionId ? decision.options.find(option => option.id === decision.chosenOptionId)?.label : undefined;
      return `<article class="panel decision-card">
  <div class="decision-head"><h3>${escapeHtml(decision.title)}</h3><span class="tag ${resolved ? "tag-success" : "tag-warning"}">${statusLabel}</span></div>
  ${decision.context ? `<p class="muted">${escapeHtml(decision.context)}</p>` : ""}
  ${options ? `<div class="decision-options">${options}</div>` : ""}
  ${!decision.options.length && chosenLabel ? `<p class="chosen-line">${L.chosenPrefix}${escapeHtml(chosenLabel)}</p>` : ""}
  ${decision.resolutionNote ? `<div class="resolution-note"><span>${L.conclusion}</span>${escapeHtml(decision.resolutionNote)}</div>` : ""}
</article>`;
    }).join("\n");
    cards.push(`<section class="ov-section"><h2 class="section-title">${L.decisions} <span class="mono muted-inline">${decisions.length}</span></h2><div class="decision-list">${decisionCards}</div></section>`);
  }
  if (groups.length) {
    const stageCards = groups.map((group, index) => {
      const number = String(index + 1).padStart(2, "0");
      const title = group.stage.title.startsWith(number) || /^\d/.test(group.stage.title) ? group.stage.title : `${number} ${group.stage.title}`;
      const boards = group.artboards.length
        ? group.artboards.map(artboard => `<button type="button" class="board-chip" data-goto="board" data-id="${escapeHtml(artboard.id)}">${escapeHtml(artboard.title)}</button>`).join("")
        : `<span class="muted">${L.navEmpty}</span>`;
      return `<article class="panel stage-card">
  <div class="stage-card-head"><h3>${escapeHtml(title)}</h3><span class="muted mono">${group.artboards.length} ${L.boardUnit}</span></div>
  ${group.stage.summary ? `<p class="muted">${escapeHtml(group.stage.summary)}</p>` : ""}
  <div class="board-chips">${boards}</div>
</article>`;
    }).join("\n");
    cards.push(`<section class="ov-section"><h2 class="section-title">${L.chapters}</h2><div class="stage-list">${stageCards}</div></section>`);
  }
  if (design.reports?.length) {
    const reports = design.reports.map(report => `<button type="button" class="panel report-card" data-goto="report" data-id="${escapeHtml(report.id)}">
  <div class="report-card-head"><h3>${escapeHtml(report.title)}</h3><span class="tag">${escapeHtml(reportKindLabels[report.kind] ?? report.kind)}</span></div>
  ${report.summary ? `<p class="muted">${escapeHtml(report.summary)}</p>` : ""}
</button>`).join("");
    cards.push(`<section class="ov-section"><h2 class="section-title">${L.attachedReports}</h2><div class="report-list">${reports}</div></section>`);
  }
  if (!cards.length) cards.push(`<div class="empty-state">${L.emptyOverview}</div>`);
  return cards.join("\n");
}

function renderCommentsHtml(design: ReportDesign, L: ShareLabels): string {
  const comments = design.comments ?? [];
  if (!comments.length) return `<div class="empty-state">${L.noComments}</div>`;
  return comments.map(comment => {
    const artboard = design.artboards.find(item => item.id === comment.artboardId);
    const status = comment.status === "resolved" ? L.commentResolved : comment.status === "sent" ? L.commentSent : L.commentPending;
    return `<article class="comment-card">
  <div class="comment-head"><span class="comment-number mono">#${comment.number ?? "·"}</span><span class="tag ${comment.status === "resolved" ? "tag-success" : "tag-warning"}">${status}</span>${artboard ? `<button type="button" class="comment-board" data-goto="board" data-id="${escapeHtml(artboard.id)}">${escapeHtml(artboard.title)}</button>` : ""}</div>
  <p class="comment-body">${escapeHtml(comment.body)}</p>
  ${comment.resolution ? `<div class="resolution-note"><span>${L.resolutionResult}</span>${escapeHtml(comment.resolution)}</div>` : ""}
</article>`;
  }).join("\n");
}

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

* { box-sizing: border-box; -webkit-tap-highlight-color: transparent; }
[hidden] { display: none !important; }
html, body { margin: 0; padding: 0; width: 100%; height: 100%; }
body {
  background: var(--t-bg-canvas);
  color: var(--t-text-primary);
  font-family: var(--t-font-sans);
  font-size: var(--t-fs-body);
  line-height: 1.55;
  display: grid;
  grid-template-columns: 220px minmax(0, 1fr);
  grid-template-rows: 48px minmax(0, 1fr);
  overflow: hidden;
}
html.kw-embed body { grid-template-rows: 40px minmax(0, 1fr); }
body.sidebar-collapsed { grid-template-columns: 0 minmax(0, 1fr); }

button { font: inherit; color: inherit; cursor: pointer; border: 0; background: none; }
a { color: inherit; }
.mono { font-family: var(--t-font-mono); font-variant-numeric: tabular-nums; }

/* Single precision topbar */
.topbar {
  grid-column: 1 / -1;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--t-sp-3);
  padding: 0 var(--t-sp-3);
  background: var(--t-bg-surface);
  border-bottom: 1px solid var(--t-border-subtle);
  z-index: 20;
  min-width: 0;
}
.top-left {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  flex: 1;
}
.top-right {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}

/* Collapse redundant title/back/theme when embedded inside Keyway workspace bar */
html.kw-embed .standalone-only { display: none !important; }
.embed-only { display: none; }
html.kw-embed .embed-only { display: inline-flex; }

.embed-crumb {
  align-items: center;
  gap: 6px;
  min-width: 0;
  font-size: var(--t-fs-meta);
  color: var(--t-text-secondary);
}
.embed-crumb-seq {
  display: inline-flex;
  align-items: center;
  height: 20px;
  padding: 0 6px;
  border-radius: var(--t-r-xs);
  background: var(--t-bg-subtle);
  color: var(--t-text-secondary);
  font-size: var(--t-fs-caption);
  font-weight: 500;
  flex-shrink: 0;
}
.embed-crumb-text {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-weight: 500;
  color: var(--t-text-primary);
}

.title-wrap { display: flex; align-items: center; gap: 8px; min-width: 0; flex: 1; }
.topbar h1 {
  margin: 0;
  font-size: var(--t-fs-body);
  font-weight: 600;
  letter-spacing: -0.01em;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

/* Badges & chips (floor >= 12px) */
.badge, .chip, .tag {
  display: inline-flex;
  align-items: center;
  height: 20px;
  padding: 0 7px;
  border-radius: var(--t-r-pill);
  font-size: var(--t-fs-caption);
  font-weight: 500;
  white-space: nowrap;
  background: var(--t-bg-subtle);
  color: var(--t-text-secondary);
  flex-shrink: 0;
}
.badge.success, .tag-success { background: var(--t-ok-soft); color: var(--t-ok); }
.badge.warning, .tag-warning { background: var(--t-warn-soft); color: var(--t-warn); }
.badge.info { background: var(--t-accent-soft); color: var(--t-accent); }

/* Button grammar: L2 Segmented, L3 Secondary, L4 Ghost Icon */
.btn-sec {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  height: 30px;
  padding: 0 10px;
  border-radius: var(--t-r-sm);
  border: 1px solid var(--t-border-control);
  background: var(--t-bg-surface);
  color: var(--t-text-secondary);
  font-size: var(--t-fs-meta);
  font-weight: 500;
  text-decoration: none;
  white-space: nowrap;
  transition: background-color var(--t-dur-fast) var(--t-ease-out), border-color var(--t-dur-fast) var(--t-ease-out), color var(--t-dur-fast) var(--t-ease-out);
}
@media (hover: hover) {
  .btn-sec:hover { background: var(--t-bg-subtle); border-color: var(--t-border-strong); color: var(--t-text-primary); }
}
.btn-sec:active { transform: scale(0.97); }
.btn-sec.active {
  background: var(--t-ink-bg);
  border-color: var(--t-ink-bg);
  color: var(--t-ink-fg);
}
.btn-sec:disabled { opacity: 0.45; cursor: not-allowed; }

.icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 30px;
  height: 30px;
  border-radius: var(--t-r-sm);
  color: var(--t-text-secondary);
  flex-shrink: 0;
  transition: background-color var(--t-dur-fast) var(--t-ease-out), color var(--t-dur-fast) var(--t-ease-out);
}
@media (hover: hover) {
  .icon-btn:hover { background: var(--t-bg-subtle); color: var(--t-text-primary); }
}
.icon-btn:active { transform: scale(0.96); }
.icon-btn.active { background: var(--t-bg-subtle); color: var(--t-text-primary); }

.segmented {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 2px;
  border-radius: var(--t-r-md);
  background: var(--t-bg-subtle);
  border: 1px solid var(--t-border-subtle);
}
.seg-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: 26px;
  padding: 0 9px;
  border-radius: var(--t-r-sm);
  font-size: var(--t-fs-caption);
  font-weight: 500;
  color: var(--t-text-secondary);
  white-space: nowrap;
  transition: background-color var(--t-dur-fast) var(--t-ease-out), color var(--t-dur-fast) var(--t-ease-out);
}
@media (hover: hover) {
  .seg-btn:hover { color: var(--t-text-primary); }
}
.seg-btn.active {
  background: var(--t-bg-surface);
  color: var(--t-text-primary);
  box-shadow: var(--t-shadow-sm);
}

/* Outline sidebar (220px, left 2px active cursor, floor >= 12px) */
.sidebar {
  grid-column: 1;
  grid-row: 2;
  overflow-y: auto;
  overscroll-behavior: contain;
  background: var(--t-bg-surface);
  border-right: 1px solid var(--t-border-subtle);
  padding: 10px 8px 24px;
}
.sidebar.collapsed, body.sidebar-collapsed .sidebar { display: none; }

.nav-divider {
  height: 1px;
  background: var(--t-border-subtle);
  margin: 8px 6px;
}
.nav-stage { margin: 8px 0 0; }
.nav-stage-title {
  font-size: var(--t-fs-caption);
  font-weight: 600;
  color: var(--t-text-muted);
  padding: 4px 10px 3px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.nav-empty { font-size: var(--t-fs-caption); color: var(--t-text-muted); padding: 4px 10px; }

.nav-item {
  position: relative;
  display: flex;
  width: 100%;
  align-items: center;
  gap: 8px;
  text-align: start;
  padding: 6px 10px;
  border-radius: var(--t-r-sm);
  font-size: var(--t-fs-meta);
  font-weight: 450;
  color: var(--t-text-secondary);
  transition: background-color var(--t-dur-fast) var(--t-ease-out), color var(--t-dur-fast) var(--t-ease-out);
}
@media (hover: hover) {
  .nav-item:hover { background: var(--t-bg-canvas); color: var(--t-text-primary); }
}
.nav-item.active {
  background: var(--t-bg-subtle);
  color: var(--t-text-primary);
  font-weight: 600;
}
.nav-item.active::before {
  content: "";
  position: absolute;
  left: 0;
  top: 5px;
  bottom: 5px;
  width: 2px;
  border-radius: 2px;
  background: var(--t-accent);
}
.nav-seq {
  font-size: var(--t-fs-caption);
  color: var(--t-text-muted);
  flex-shrink: 0;
  width: 18px;
}
.nav-item.active .nav-seq { color: var(--t-accent); }
.nav-label { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.nav-kind { font-size: var(--t-fs-caption); color: var(--t-text-muted); flex-shrink: 0; }

/* Main viewport */
.main { grid-column: 2; grid-row: 2; overflow: hidden; position: relative; min-width: 0; }
.view { display: none; height: 100%; overflow: auto; }
.view.active { display: block; }
#view-board.active { display: flex; flex-direction: column; overflow: hidden; }

/* Overview & Report views */
.overview-wrap { max-width: 980px; margin: 0 auto; padding: var(--t-sp-6) var(--t-sp-6) 48px; display: flex; flex-direction: column; gap: var(--t-sp-4); }
.panel {
  background: var(--t-bg-surface);
  border: 1px solid var(--t-border-subtle);
  border-radius: var(--t-r-lg);
  padding: var(--t-sp-4) var(--t-sp-5);
}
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
@media (hover: hover) {
  .board-chip:hover { border-color: var(--t-border-strong); background: var(--t-bg-subtle); }
}
.report-card { text-align: start; width: 100%; }
@media (hover: hover) {
  .report-card:hover { border-color: var(--t-border-strong); }
}
.empty-state { padding: 48px 20px; text-align: center; color: var(--t-text-muted); font-size: var(--t-fs-meta); }

/* Single artboard inspection view */
.board-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  height: 36px;
  padding: 0 var(--t-sp-4);
  background: var(--t-bg-surface);
  border-bottom: 1px solid var(--t-border-subtle);
  flex-shrink: 0;
}
.board-meta { min-width: 0; display: flex; align-items: center; gap: 8px; }
#board-title { font-size: var(--t-fs-meta); font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
#board-note { font-size: var(--t-fs-caption); color: var(--t-text-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 44vw; }
#board-note:empty { display: none; }
.board-nav { display: flex; align-items: center; gap: 4px; flex-shrink: 0; }
.board-nav button, .board-nav a {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: 26px;
  padding: 0 8px;
  border-radius: var(--t-r-sm);
  border: 1px solid var(--t-border-control);
  background: var(--t-bg-surface);
  font-size: var(--t-fs-caption);
  color: var(--t-text-secondary);
  text-decoration: none;
}
@media (hover: hover) {
  .board-nav button:not(:disabled):hover, .board-nav a:hover { background: var(--t-bg-subtle); color: var(--t-text-primary); }
}
.board-nav button:disabled { opacity: 0.4; cursor: not-allowed; }
#board-pos { font-size: var(--t-fs-caption); color: var(--t-text-muted); min-width: 42px; text-align: center; }

.canvas-scroll { flex: 1; min-height: 0; overflow: auto; padding: var(--t-sp-4) var(--t-sp-5) var(--t-sp-6); }
.stage-wrap { min-height: 100%; display: flex; align-items: flex-start; justify-content: center; }
.stage-wrap.actual { align-items: flex-start; justify-content: flex-start; }
#frame-scale { position: relative; overflow: hidden; background: #fff; border: 1px solid var(--t-border-subtle); border-radius: var(--t-r-md); flex-shrink: 0; }
.stage-wrap.phone #frame-scale { border-radius: 24px; border: 5px solid var(--t-bg-surface); box-shadow: 0 0 0 1px var(--t-border-control); }
#stage-frame { position: absolute; top: 0; left: 0; border: 0; background: #fff; transform-origin: top left; display: block; }
#stage-image { display: block; max-width: 100%; height: auto; background: #fff; }

/* Continuous presentation deck (zero backdrop-filter, 36px quiet sticky bar) */
.deck-wrap { width: 100%; max-width: 1640px; margin: 0 auto; padding: var(--t-sp-4) var(--t-sp-5) 56px; display: flex; flex-direction: column; gap: var(--t-sp-4); }
.deck-hero {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: var(--t-sp-3);
  padding: var(--t-sp-3) var(--t-sp-4);
  background: var(--t-bg-surface);
  border: 1px solid var(--t-border-subtle);
  border-radius: var(--t-r-lg);
}
.deck-hero-main { flex: 1; min-width: 220px; display: flex; flex-direction: column; gap: 3px; }
.deck-hero-title-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.deck-hero h2 { margin: 0; font-size: var(--t-fs-section); font-weight: 600; letter-spacing: -0.01em; }
.deck-hero-desc { margin: 0; font-size: var(--t-fs-meta); color: var(--t-text-secondary); line-height: 1.5; max-width: 78ch; }

.deck-card {
  background: var(--t-bg-surface);
  border: 1px solid var(--t-border-subtle);
  border-radius: var(--t-r-lg);
  overflow: visible;
  scroll-margin-top: 12px;
  transition: border-color var(--t-dur-base) var(--t-ease-out);
}
.deck-card.flash { border-color: var(--t-accent); }

.deck-card-head {
  position: sticky;
  top: 0;
  z-index: 6;
  height: 36px;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 0 10px 0 12px;
  border-bottom: 1px solid var(--t-border-subtle);
  border-radius: 11px 11px 0 0;
  background: var(--t-bg-surface);
  transform: translateZ(0);
}
.deck-num {
  display: inline-flex;
  align-items: center;
  height: 20px;
  padding: 0 6px;
  border-radius: var(--t-r-xs);
  background: var(--t-bg-subtle);
  color: var(--t-text-secondary);
  font-size: var(--t-fs-caption);
  font-weight: 600;
  flex-shrink: 0;
}
.deck-card-meta { flex: 1; min-width: 0; display: flex; align-items: baseline; gap: 8px; }
.deck-card-meta h3 { margin: 0; font-size: var(--t-fs-meta); font-weight: 600; color: var(--t-text-primary); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.deck-card-sub { font-size: var(--t-fs-caption); color: var(--t-text-muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.deck-card-actions { display: flex; align-items: center; gap: 2px; flex-shrink: 0; }
.card-icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  border-radius: var(--t-r-sm);
  color: var(--t-text-muted);
  text-decoration: none;
  transition: background-color var(--t-dur-fast) var(--t-ease-out), color var(--t-dur-fast) var(--t-ease-out);
}
@media (hover: hover) {
  .card-icon-btn:hover { background: var(--t-bg-subtle); color: var(--t-text-primary); }
}
.card-icon-btn.copied { color: var(--t-ok); background: var(--t-ok-soft); }

.deck-stage-wrap {
  width: 100%;
  display: flex;
  justify-content: center;
  align-items: flex-start;
  overflow-x: hidden;
  background: #fff;
  border-radius: 0 0 11px 11px;
  contain: layout style;
}
.deck-stage-wrap.actual { overflow-x: auto; justify-content: flex-start; }
.deck-stage-wrap.phone { padding: 20px 12px; background: var(--t-bg-canvas); }
.deck-frame-scale { position: relative; overflow: hidden; flex-shrink: 0; background: #fff; }
.deck-stage-wrap.phone .deck-frame-scale { border-radius: 24px; border: 5px solid var(--t-bg-surface); box-shadow: 0 0 0 1px var(--t-border-control); }
.deck-frame { position: absolute; top: 0; left: 0; border: 0; background: #fff; transform-origin: top left; display: block; }
.deck-image { display: block; width: 100%; height: auto; max-width: 100%; background: #fff; }
.deck-stage-wrap.phone .deck-image { border-radius: 18px; }

.deck-top-btn {
  position: fixed;
  right: 18px;
  bottom: 18px;
  z-index: 25;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 32px;
  padding: 0 11px;
  border-radius: var(--t-r-pill);
  border: 1px solid var(--t-border-control);
  background: var(--t-bg-surface);
  box-shadow: var(--t-shadow-overlay);
  font-size: var(--t-fs-caption);
  font-weight: 500;
  color: var(--t-text-primary);
  transform: translateZ(0);
}
@media (hover: hover) {
  .deck-top-btn:hover { border-color: var(--t-border-strong); background: var(--t-bg-subtle); }
}

/* Report prose */
.report-wrap { max-width: 820px; margin: 0 auto; padding: var(--t-sp-5) var(--t-sp-6) 48px; }
.prose { background: var(--t-bg-surface); border: 1px solid var(--t-border-subtle); border-radius: var(--t-r-lg); padding: 22px 26px; line-height: 1.7; }
.prose h1, .prose h2, .prose h3, .prose h4 { line-height: 1.3; margin: 1.15em 0 .5em; }
.prose h1:first-child, .prose h2:first-child { margin-top: 0; }
.prose h1 { font-size: var(--t-fs-page); } .prose h2 { font-size: var(--t-fs-section); } .prose h3 { font-size: var(--t-fs-body); }
.prose p { margin: .6em 0; white-space: pre-wrap; max-width: 72ch; }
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

/* Comments panel */
.comments-drawer {
  position: fixed;
  top: 48px;
  right: 0;
  bottom: 0;
  width: min(340px, 92vw);
  background: var(--t-bg-surface);
  border-left: 1px solid var(--t-border-subtle);
  box-shadow: var(--t-shadow-overlay);
  z-index: 40;
  display: flex;
  flex-direction: column;
}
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

/* Zero-chrome Interactive Demo Mode & Infinite Spatial Storytelling Whiteboard */
body[data-view="demo"],
body[data-view="spatial"][data-spatial-immersive="true"] { display: block !important; overflow: hidden; }
body[data-view="demo"] .topbar,
body[data-view="demo"] .sidebar,
body[data-view="demo"] .mobile-bar,
body[data-view="demo"] .comments-drawer,
body[data-view="spatial"][data-spatial-immersive="true"] .topbar,
body[data-view="spatial"][data-spatial-immersive="true"] .sidebar,
body[data-view="spatial"][data-spatial-immersive="true"] .mobile-bar,
body[data-view="spatial"][data-spatial-immersive="true"] .comments-drawer { display: none !important; }
body[data-view="demo"] .main,
body[data-view="spatial"][data-spatial-immersive="true"] .main { position: fixed; inset: 0; width: 100%; height: 100%; overflow: hidden; background: var(--t-bg-canvas); }
#view-demo, #view-spatial { position: relative; width: 100%; height: 100%; overflow: hidden; }
.spatial-stage { position: relative; width: 100%; height: 100%; overflow: hidden; background-color: var(--t-bg-canvas); background-image: radial-gradient(color-mix(in srgb, var(--t-text-muted) 22%, transparent) 1px, transparent 1px); background-size: 24px 24px; cursor: grab; touch-action: none; }
.spatial-stage.is-dragging { cursor: grabbing; }
.spatial-world { position: absolute; left: 0; top: 0; transform-origin: 0 0; }
.spatial-world.is-dragging iframe { pointer-events: none; }
.spatial-edges { position: absolute; left: 0; top: 0; width: 1px; height: 1px; overflow: visible; pointer-events: none; z-index: 0; }
.spatial-edge { pointer-events: auto; cursor: pointer; }
.spatial-edge-draw { animation: sp-edge-flow 460ms cubic-bezier(0.2, 0, 0, 1) forwards; }
@keyframes sp-edge-flow { from { stroke-dashoffset: var(--sp-edge-len, 300); } to { stroke-dashoffset: 0; } }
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
  .spatial-edge-draw { animation: none; stroke-dashoffset: 0; }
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
  .topbar {
    height: auto;
    min-height: 44px;
    padding: 8px 12px;
    gap: 8px;
    flex-wrap: wrap;
    flex-shrink: 0;
  }
  .top-left { flex: 1 1 100%; min-width: 0; justify-content: space-between; }
  .top-right { flex: 1 1 100%; justify-content: space-between; }
  html.kw-embed .topbar {
    min-height: 40px;
    padding: 4px 10px;
    flex-wrap: nowrap;
  }
  html.kw-embed .top-left { display: none; }
  html.kw-embed .top-right { flex: 1 1 auto; justify-content: space-between; }
  .sidebar { display: none !important; }
  .main { flex: 1; min-height: 0; height: auto; }
  .hide-mobile { display: none !important; }
  .overview-wrap, .report-wrap { padding: 14px 12px 64px; }
  .deck-wrap { padding: 10px 10px 64px; gap: 10px; }
  .deck-hero {
    padding: 12px;
    flex-direction: column;
    align-items: stretch;
    gap: 8px;
  }
  .deck-hero .btn-sec { align-self: flex-start; }
  .deck-card-sub { display: none; }
  .canvas-scroll { padding: 10px 10px 64px; }
  .board-bar { padding: 0 10px; }
  #board-note { display: none; }
  .board-nav .nav-step-btn, .board-nav #board-pos { display: none; }
  .mobile-bar {
    display: flex;
    position: fixed;
    left: 16px;
    right: 16px;
    bottom: max(10px, calc(env(safe-area-inset-bottom, 0px) - 6px));
    padding: 5px 8px;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
    border-radius: 9999px;
    background: linear-gradient(180deg, rgba(255, 255, 255, 0.84) 0%, rgba(255, 255, 255, 0.70) 100%);
    -webkit-backdrop-filter: saturate(200%) blur(24px);
    backdrop-filter: saturate(200%) blur(24px);
    border: 1px solid rgba(255, 255, 255, 0.88);
    box-shadow: 0 10px 30px rgba(15, 23, 42, 0.12), 0 2px 8px rgba(15, 23, 42, 0.05), inset 0 1px 0.5px rgba(255, 255, 255, 0.95);
    z-index: 30;
  }
  .mobile-bar button {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 4px;
    min-height: 38px;
    padding: 0 12px;
    border: 0;
    border-radius: 9999px;
    background: transparent;
    font-size: var(--t-fs-meta);
    font-weight: 600;
    color: var(--t-text-primary);
    white-space: nowrap;
  }
  .mobile-bar button:active:not(:disabled) {
    background: var(--t-bg-subtle);
    color: var(--t-text-primary);
  }
  .mobile-bar button:disabled { opacity: 0.35; cursor: not-allowed; }
  #m-dir {
    min-height: 30px;
    padding: 0 14px;
    border-radius: var(--t-r-pill);
    background: var(--t-bg-subtle);
    color: var(--t-text-primary);
    font-weight: 600;
  }
  .mobile-drawer {
    display: block;
    position: fixed;
    left: 0;
    right: 0;
    bottom: calc(44px + max(4px, calc(env(safe-area-inset-bottom, 0px) * 0.45)));
    max-height: 66vh;
    overflow-y: auto;
    overscroll-behavior: contain;
    background: var(--t-bg-surface);
    border-top: 1px solid var(--t-border-subtle);
    border-radius: 14px 14px 0 0;
    box-shadow: var(--t-shadow-overlay);
    z-index: 35;
    padding: 8px 10px 14px;
  }
  .mobile-drawer[hidden] { display: none; }
  .mobile-drawer-head { display: flex; align-items: center; justify-content: space-between; padding: 6px 8px 8px; font-size: var(--t-fs-meta); font-weight: 600; }
  .comments-drawer { top: 44px; width: 100%; border-left: 0; }
  html.kw-embed .comments-drawer { top: 40px; }
  .deck-top-btn { right: 12px; bottom: calc(54px + max(4px, calc(env(safe-area-inset-bottom, 0px) * 0.45))); }
}
</style>
</head>
<body data-view="deck">
<header class="topbar">
  <div class="top-left">
    <a id="hub-back" class="btn-sec standalone-only" href="../../" hidden>
      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m15 18-6-6 6-6"/></svg>
      <span>${L.hubBack}</span>
    </a>
    <button type="button" id="nav-toggle" class="icon-btn hide-mobile" aria-label="${L.navToggleLabel}" title="${L.navToggleLabel}">
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect width="18" height="18" x="3" y="3" rx="2"/><path d="M9 3v18"/></svg>
    </button>
    <div class="title-wrap standalone-only">
      <h1 id="share-title">${escapeHtml(title)}</h1>
      <span id="status-badge" class="badge ${status.tone}">${escapeHtml(status.label)}</span>
    </div>
    <div class="embed-only embed-crumb">
      <span class="embed-crumb-seq mono" id="embed-seq">${allBoards.length ? `01/${String(allBoards.length).padStart(2, "0")}` : "00"}</span>
      <span class="embed-crumb-text" id="embed-label">${escapeHtml(firstBoard ? stripLeadingNumber(firstBoard.title) : L.navOverview)}</span>
      <span class="badge ${status.tone}">${escapeHtml(status.label)}</span>
    </div>
  </div>

  <div class="top-right">
    <div class="segmented" role="tablist" aria-label="${L.viewModeLabel}">
      <button type="button" class="seg-btn" id="mode-overview" role="tab" data-goto="overview" title="${L.modeOverview} (1)">${L.modeOverview}</button>
      ${allBoards.length ? `<button type="button" class="seg-btn active" id="mode-deck" role="tab" data-goto="deck" title="${L.modeDeck} (2)">${L.modeDeck}</button><button type="button" class="seg-btn" id="mode-single" role="tab" data-goto="single" title="${L.modeSingle} (3)">${L.modeSingle}</button><button type="button" class="seg-btn" id="mode-demo" role="tab" data-goto="demo" title="${L.modeDemo} (4)">${L.modeDemo}</button><button type="button" class="seg-btn" id="mode-spatial" role="tab" data-goto="spatial" title="${L.modeSpatial} (5)">${L.modeSpatial}</button>` : ""}
    </div>
    ${allBoards.length ? `<div id="zoom-controls" class="segmented hide-mobile" role="group" aria-label="${L.zoomModeLabel}">
      <button type="button" class="seg-btn active" id="zoom-fit" data-zoom="fit" title="${L.zoomFit} (f)">${L.zoomFit}</button>
      <button type="button" class="seg-btn" id="zoom-actual" data-zoom="actual" title="${L.zoomActual} (f)">${L.zoomActual}</button>
    </div>` : ""}
    ${commentsCount ? `<button type="button" class="btn-sec" id="comments-toggle" title="${L.comments} (c)">${L.comments} <span class="mono">${commentsCount}</span></button>` : ""}
  </div>
</header>

<aside class="sidebar" id="sidebar">
  <nav aria-label="${L.directoryLabel}">${nav}</nav>
</aside>

<main class="main" id="main">
  <section class="view" id="view-deck" data-view="deck">
    <div class="deck-wrap" id="deck-wrap">${renderDeckHtml(design, groups, L)}</div>
    <button type="button" class="deck-top-btn" id="deck-top-btn" hidden>
      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m18 15-6-6-6 6"/></svg>
      <span>${L.deckBackTop}</span>
    </button>
  </section>

  <section class="view" id="view-overview" data-view="overview">
    <div class="overview-wrap">${renderOverviewHtml(design, groups, L, reportKindLabels)}</div>
  </section>

  <section class="view" id="view-board" data-view="board">
    <div class="board-bar">
      <div class="board-meta"><span id="board-title"></span><span id="board-note"></span></div>
      <div class="board-nav">
        <button type="button" class="nav-step-btn" id="prev-board" aria-label="${L.prevPage}">‹ ${L.prevPage}</button>
        <span id="board-pos" class="mono"></span>
        <button type="button" class="nav-step-btn" id="next-board" aria-label="${L.nextPage}">${L.nextPage} ›</button>
        <a id="open-board" target="_blank" rel="noopener" title="${L.openNewWindow}">${L.openFullPage} ↗</a>
      </div>
    </div>
    <div class="canvas-scroll" id="canvas-scroll">
      <div class="stage-wrap" id="stage-wrap">
        <div id="frame-scale">
          <iframe id="stage-frame" title="${L.stagePreview}" sandbox="allow-scripts" loading="lazy"${firstIsImage ? " hidden" : firstBoard ? ` src="${escapeHtml(firstSrc)}" data-board-id="${escapeHtml(firstBoard.id)}"` : ""}></iframe>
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
        <iframe id="demo-frame" title="${L.modeDemo}" sandbox="allow-scripts"></iframe>
        <img id="demo-image" alt="" hidden>
      </div>
    </div>
    <div class="demo-capsule-wrap">
      <button type="button" class="demo-capsule demo-btn" id="demo-expand" hidden>${L.demoExpand}</button>
      <div class="demo-capsule" id="demo-capsule">
        <button type="button" class="demo-btn" id="demo-back" aria-label="${L.prevPage}" disabled>‹</button>
        <button type="button" class="demo-btn" id="demo-fwd" aria-label="${L.nextPage}" disabled>›</button>
        <select class="demo-select" id="demo-picker" aria-label="${L.directory}"></select>
        <span class="demo-sep"></span>
        <button type="button" class="demo-btn active" id="demo-vp-desk">${L.demoDesktop}</button>
        <button type="button" class="demo-btn" id="demo-vp-mob">${L.demoMobile}</button>
        <span class="demo-sep"></span>
        <button type="button" class="demo-btn active" data-demo-speed="1">1×</button>
        <button type="button" class="demo-btn" data-demo-speed="0.25">0.25×</button>
        <button type="button" class="demo-btn" data-demo-speed="0.1">0.1×</button>
        <button type="button" class="demo-btn" id="demo-replay">${L.demoReplay}</button>
        <button type="button" class="demo-btn" id="demo-reduced">${L.demoReduced}</button>
        <span class="demo-sep"></span>
        <button type="button" class="demo-btn" data-ink-toggle="laser">${L.inkLaser}</button>
        <button type="button" class="demo-btn" data-ink-toggle="pen">${L.inkPen}</button>
        <button type="button" class="demo-btn" data-ink-clear hidden>${L.inkClear}</button>
        <span class="demo-sep"></span>
        <button type="button" class="demo-btn" id="demo-reset">${L.demoReset}</button>
        <button type="button" class="demo-btn" id="demo-copy">${L.demoCopy}</button>
        <button type="button" class="demo-btn" id="demo-collapse" title="▾">▾</button>
        <button type="button" class="demo-btn" id="demo-exit">${L.demoExit}</button>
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
  <canvas class="ink-overlay" id="ink-overlay"></canvas>
</main>

${commentsCount ? `<aside class="comments-drawer" id="comments-drawer" hidden>
  <div class="drawer-head"><span>${L.comments} <span class="mono muted-inline">${commentsCount}</span></span><button type="button" class="icon-btn" id="comments-close" aria-label="${L.closeComments}">×</button></div>
  <div class="drawer-body">${renderCommentsHtml(design, L)}</div>
</aside>` : ""}

<div class="mobile-drawer" id="mobile-drawer" hidden>
  <div class="mobile-drawer-head"><span>${L.directory}</span><button type="button" class="icon-btn" id="mobile-drawer-close" aria-label="${L.closeDirectory}">×</button></div>
  <nav aria-label="${L.directoryLabel}">${nav}</nav>
</div>

<footer class="mobile-bar">
  <button type="button" id="m-prev" aria-label="${L.prevPage}"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m15 18-6-6 6-6"/></svg><span>${L.prevPage}</span></button>
  <button type="button" id="m-dir">${L.dirDown}</button>
  <button type="button" id="m-next" aria-label="${L.nextPage}"><span>${L.nextPage}</span><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 18 6-6-6-6"/></svg></button>
</footer>

<script>
window.__SHARE__ = ${safeJsonForScript({ ...shareData, statusLabel: status.label, statusTone: status.tone })};
(function () {
  var isEmbedded = false;
  try { isEmbedded = window.self !== window.top; } catch (e) { isEmbedded = true; }
  if (isEmbedded) document.documentElement.classList.add("kw-embed");

  var data = window.__SHARE__ || { title: "", boards: [], reports: [] };
  var boards = data.boards || [];
  var reports = data.reports || [];
  var state = { view: "deck", boardId: boards[0] ? boards[0].id : null, reportId: null, zoom: "fit" };
  var measuredHeights = Object.create(null);

  var frame = document.getElementById("stage-frame");
  var stageImage = document.getElementById("stage-image");
  var frameScale = document.getElementById("frame-scale");
  var stageWrap = document.getElementById("stage-wrap");
  var canvasScroll = document.getElementById("canvas-scroll");
  var deckView = document.getElementById("view-deck");
  var deckTopBtn = document.getElementById("deck-top-btn");
  var hubBack = document.getElementById("hub-back");
  var embedSeq = document.getElementById("embed-seq");
  var embedLabel = document.getElementById("embed-label");
  var modeOverviewBtn = document.getElementById("mode-overview");
  var modeDeckBtn = document.getElementById("mode-deck");
  var modeSingleBtn = document.getElementById("mode-single");
  var modeDemoBtn = document.getElementById("mode-demo");
  var modeSpatialBtn = document.getElementById("mode-spatial");
  var spatialStage = document.getElementById("spatial-stage");
  var spatialWorld = document.getElementById("spatial-world");
  var spatialEdges = document.getElementById("spatial-edges");
  var spatialBar = document.getElementById("spatial-bar");
  var inkCanvas = document.getElementById("ink-overlay");
  var connections = data.connections || [];
  var explicitStoryOrder = data.storyOrder || [];
  var demoStage = document.getElementById("demo-stage");
  var demoFrame = document.getElementById("demo-frame");
  var demoImage = document.getElementById("demo-image");
  var demoCapsule = document.getElementById("demo-capsule");
  var demoExpand = document.getElementById("demo-expand");
  var demoBackBtn = document.getElementById("demo-back");
  var demoFwdBtn = document.getElementById("demo-fwd");
  var demoPicker = document.getElementById("demo-picker");
  var demoVpDesk = document.getElementById("demo-vp-desk");
  var demoVpMob = document.getElementById("demo-vp-mob");
  var demoReplayBtn = document.getElementById("demo-replay");
  var demoReducedBtn = document.getElementById("demo-reduced");
  var demoResetBtn = document.getElementById("demo-reset");
  var demoCopyBtn = document.getElementById("demo-copy");
  var demoCollapseBtn = document.getElementById("demo-collapse");
  var demoExitBtn = document.getElementById("demo-exit");
  var demoStorageKey = "dc-demo-state:" + (location.pathname || "local");
  var demoState = {};
  try {
    var savedDemo = window.sessionStorage && window.sessionStorage.getItem(demoStorageKey);
    if (savedDemo) { var parsedDemo = JSON.parse(savedDemo); if (parsedDemo && typeof parsedDemo === "object" && !Array.isArray(parsedDemo)) demoState = parsedDemo; }
  } catch (e) {}
  var demoMotion = { speed: 1, reduced: false };
  var demoHistory = [];
  var demoCursor = -1;
  var demoViewport = "desktop";
  var zoomControls = document.getElementById("zoom-controls");
  var suppressSpyUntil = 0;
  var pendingDeckAnchor = null;
  var pendingDeckAnchorUntil = 0;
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
  var commentsToggle = document.getElementById("comments-toggle");
  var zoomFit = document.getElementById("zoom-fit");
  var zoomActual = document.getElementById("zoom-actual");

  // Detect whether user navigated here from the share hub (never expose back button to guest shares)
  var canReturnToHub = false;
  if (/^https?:$/.test(location.protocol)) {
    var fromHub = new URLSearchParams(location.search).get("from") === "hub";
    var refSameHub = false;
    try {
      if (document.referrer) {
        var ru = new URL(document.referrer);
        var hubRoot = new URL("../../", location.href).pathname;
        var hubList = new URL("../", location.href).pathname;
        var rp = ru.pathname;
        var hubListNoSlash = hubList.endsWith("/") ? hubList.slice(0, -1) : hubList;
        refSameHub = ru.origin === location.origin && (
          rp === hubRoot || rp === hubRoot + "index.html" ||
          rp === hubList || rp === hubListNoSlash || rp === hubList + "index.html"
        );
      }
    } catch (e) {}
    canReturnToHub = fromHub || refSameHub;
    if (hubBack && canReturnToHub) {
      hubBack.hidden = false;
      if (isEmbedded) {
        hubBack.addEventListener("click", function (ev) {
          if (ev.button === 0 && !ev.metaKey && !ev.ctrlKey && !ev.shiftKey && !ev.altKey) {
            ev.preventDefault();
            location.replace("../../");
          }
        });
      }
    }
  }

  // Keyway workspace bridge: lift title, back button and current page path into Keyway's single bar
  if (isEmbedded) {
    try {
      window.parent.postMessage({ type: "keyway:ready" }, location.origin);
      window.parent.postMessage({
        type: "keyway:nav",
        title: data.title,
        subTitle: data.title,
        canBack: canReturnToHub,
        backLabel: "${L.hubBack}",
        path: location.pathname
      }, location.origin);
    } catch (e) {}
    window.addEventListener("message", function (ev) {
      if (ev.origin !== location.origin || !ev.data || typeof ev.data !== "object") return;
      if (ev.data.type === "keyway:back" && canReturnToHub) {
        location.replace("../../");
      }
    });
  }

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
  function syncEmbedCrumb() {
    if (!embedSeq || !embedLabel) return;
    if (state.view === "overview") {
      embedSeq.textContent = "00";
      embedLabel.textContent = "${L.navOverview}";
      return;
    }
    if (state.view === "report") {
      var found = null;
      for (var i = 0; i < reports.length; i += 1) if (reports[i].id === state.reportId) found = reports[i];
      embedSeq.textContent = "${L.attachedReports}";
      embedLabel.textContent = found ? found.title : "${L.attachedReports}";
      return;
    }
    var idx = boardIndex(state.boardId);
    var board = idx >= 0 ? boards[idx] : boards[0];
    if (board) {
      var n = String(idx >= 0 ? idx + 1 : 1).padStart(2, "0");
      var t = String(boards.length).padStart(2, "0");
      embedSeq.textContent = n + "/" + t;
      embedLabel.textContent = board.displayTitle || board.title;
    }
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
      el.classList.toggle("active", active);
      if (el.getAttribute("role") === "tab") el.setAttribute("aria-selected", active ? "true" : "false");
    }
    if (modeOverviewBtn) modeOverviewBtn.classList.toggle("active", state.view === "overview");
    if (modeDeckBtn) modeDeckBtn.classList.toggle("active", state.view === "deck");
    if (modeSingleBtn) modeSingleBtn.classList.toggle("active", state.view === "board");
    if (modeDemoBtn) modeDemoBtn.classList.toggle("active", state.view === "demo");
    if (modeSpatialBtn) modeSpatialBtn.classList.toggle("active", state.view === "spatial");
    syncEmbedCrumb();
  }
  function showView(view) {
    state.view = view;
    var views = document.querySelectorAll(".view");
    for (var i = 0; i < views.length; i += 1) {
      views[i].classList.toggle("active", views[i].getAttribute("data-view") === view);
    }
    document.body.setAttribute("data-view", view);
    var isZoomable = view === "board" || view === "deck";
    if (zoomControls) zoomControls.hidden = !isZoomable;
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
    if (!wrap || !scaleBox) return;
    var width = board.width || 1440;
    var isPhone = width <= 520;
    if (board.isImage) {
      var img = wrap.querySelector("img.deck-image");
      if (!img) return;
      wrap.classList.toggle("actual", state.zoom === "actual");
      wrap.classList.toggle("phone", state.zoom !== "actual" && isPhone);
      if (state.zoom === "actual") {
        scaleBox.style.width = width + "px";
        scaleBox.style.height = "auto";
        img.style.width = width + "px";
      } else {
        scaleBox.style.width = isPhone ? Math.min(width, 390) + "px" : "100%";
        scaleBox.style.height = "auto";
        img.style.width = "100%";
      }
      return;
    }
    var iframe = wrap.querySelector("iframe.deck-frame");
    if (!iframe) return;
    var baseHeight = board.height || (isPhone ? 844 : 760);
    var measured = measuredHeights[board.id] || 0;
    var height = Math.min(24000, Math.max(baseHeight, measured));
    if (state.zoom === "actual") {
      wrap.classList.remove("phone");
      wrap.classList.add("actual");
      var aw = width + "px";
      var ah = height + "px";
      if (iframe.style.width !== aw) iframe.style.width = aw;
      if (iframe.style.height !== ah) iframe.style.height = ah;
      if (iframe.style.transform !== "none") iframe.style.transform = "none";
      if (scaleBox.style.width !== aw) scaleBox.style.width = aw;
      if (scaleBox.style.height !== ah) scaleBox.style.height = ah;
      return;
    }
    var rect = wrap.getBoundingClientRect();
    var padX = isPhone ? 24 : 0;
    var availW = Math.max(240, Math.floor((rect.width || 960) - padX));
    var expandToFill = !isPhone && !board.height && availW > width;
    var renderW = expandToFill ? availW : width;
    var scale = Math.min(1, availW / renderW);
    scale = Math.max(scale, 0.25);
    wrap.classList.remove("actual");
    wrap.classList.toggle("phone", isPhone);
    var rw = renderW + "px";
    var rh = height + "px";
    var tf = scale === 1 ? "none" : "scale(" + scale + ")";
    var sw = Math.round(renderW * scale) + "px";
    var sh = Math.round(height * scale) + "px";
    if (iframe.style.width !== rw) iframe.style.width = rw;
    if (iframe.style.height !== rh) iframe.style.height = rh;
    if (iframe.style.transform !== tf) iframe.style.transform = tf;
    if (scaleBox.style.width !== sw) scaleBox.style.width = sw;
    if (scaleBox.style.height !== sh) scaleBox.style.height = sh;
  }
  function layoutDeck() {
    if (state.view !== "deck") return;
    for (var i = 0; i < boards.length; i += 1) layoutDeckCard(boards[i]);
  }
  function scrollDeckToBoard(id, smooth, keepAnchored) {
    var card = findByAttr("data-deck-board", id);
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
    setTimeout(function () { card.classList.remove("flash"); }, 700);
  }
  function resolveBoardTarget(target) {
    if (!target) return null;
    if (boardIndex(target) >= 0) return target;
    var clean = String(target).replace(/^\\.\\//, "").split(/[?#]/)[0];
    for (var i = 0; i < boards.length; i += 1) {
      var file = boards[i].file || "";
      if (file === clean || file.split("/").pop() === clean) return boards[i].id;
    }
    return null;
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
    if (boardId) scrollDeckToBoard(boardId, Boolean(pushHash), !pushHash);
    if (mobileDrawer) mobileDrawer.hidden = true;
  }
  function layoutBoard() {
    var board = currentBoard();
    if (!board || state.view !== "board") return;
    var width = board.width || 1440;
    var isPhone = width <= 520;
    if (board.isImage && stageImage) {
      stageWrap.classList.toggle("actual", state.zoom === "actual");
      stageWrap.classList.toggle("phone", state.zoom !== "actual" && isPhone);
      if (state.zoom === "actual") {
        frameScale.style.width = width + "px";
        frameScale.style.height = "auto";
        stageImage.style.width = width + "px";
      } else {
        var imgRect = canvasScroll.getBoundingClientRect();
        var maxW = Math.max(200, Math.min(width, imgRect.width - (isPhone ? 24 : 40)));
        frameScale.style.width = Math.round(maxW) + "px";
        frameScale.style.height = "auto";
        stageImage.style.width = "100%";
      }
      return;
    }
    var baseHeight = board.height || (isPhone ? 844 : 900);
    var measured = measuredHeights[board.id] || 0;
    var height = Math.min(24000, Math.max(baseHeight, measured));
    if (state.zoom === "actual") {
      stageWrap.classList.remove("phone");
      stageWrap.classList.add("actual");
      frame.style.width = width + "px";
      frame.style.height = height + "px";
      frame.style.transform = "none";
      frameScale.style.width = width + "px";
      frameScale.style.height = height + "px";
      return;
    }
    var rect = canvasScroll.getBoundingClientRect();
    var padX = isPhone ? 24 : 40;
    var padY = 40;
    var availW = Math.max(200, rect.width - padX);
    var availH = Math.max(200, rect.height - padY);
    var scale = Math.min(1, availW / width);
    if (isPhone && height <= baseHeight + 24) scale = Math.min(scale, availH / height);
    scale = Math.max(scale, 0.25);
    stageWrap.classList.remove("actual");
    stageWrap.classList.toggle("phone", isPhone);
    frame.style.width = width + "px";
    frame.style.height = height + "px";
    frame.style.transform = scale === 1 ? "none" : "scale(" + scale + ")";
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
    if (board.isImage && stageImage) {
      frame.hidden = true;
      stageImage.hidden = false;
      stageImage.setAttribute("data-board-id", id);
      stageImage.alt = board.title;
      if (stageImage.getAttribute("src") !== board.src) stageImage.src = board.src;
    } else {
      if (stageImage) stageImage.hidden = true;
      frame.hidden = false;
      if (frame.getAttribute("data-board-id") !== id) {
        frame.setAttribute("data-board-id", id);
        frame.src = board.src;
      } else {
        requestFrameSize();
      }
    }
    boardTitle.textContent = board.title;
    boardNote.textContent = board.note || "";
    boardPos.textContent = (index + 1) + " / " + boards.length;
    if (prevBtn) prevBtn.disabled = index <= 0;
    if (nextBtn) nextBtn.disabled = index >= boards.length - 1;
    if (openBoard) openBoard.href = board.src;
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
    parts.push("<div class=\\"panel\\"><div class=\\"compare-head\\"><span class=\\"tag " + tone + "\\">" + verdict + "</span>" + (body.baselineVersion ? "<span class=\\"muted\\">${L.baselinePrefix}" + esc(body.baselineVersion) + "</span>" : "") + "</div><p>" + esc(body.summary || "") + "</p></div>");
    if (body.pairs && body.pairs.length) {
      parts.push("<div class=\\"panel\\"><h2>${L.pairsTitle}</h2>");
      body.pairs.forEach(function (pair) {
        parts.push("<div class=\\"compare-check\\"><span class=\\"compare-mark\\">" + (pair.matched ? "✓" : "✗") + "</span><div><strong>" + esc(pair.title || "") + "</strong>" + (pair.note ? "<div class=\\"muted\\">" + esc(pair.note) + "</div>" : "") + "</div></div>");
      });
      parts.push("</div>");
    }
    if (body.checklist && body.checklist.length) {
      parts.push("<div class=\\"panel\\"><h2>${L.checklistTitle}</h2>");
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

  function toggleComments() {
    if (!commentsDrawer) return;
    commentsDrawer.hidden = !commentsDrawer.hidden;
    if (commentsToggle) commentsToggle.classList.toggle("active", !commentsDrawer.hidden);
  }
  function toggleSidebar() {
    document.body.classList.toggle("sidebar-collapsed");
    layoutBoard();
    layoutDeck();
  }

  function fallbackCopyText(text) {
    try {
      var ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      var ok = document.execCommand("copy");
      ta.remove();
      return Boolean(ok);
    } catch (e) {
      return false;
    }
  }
  function copyTextToClipboard(text) {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      return navigator.clipboard.writeText(text).then(function () { return true; }, function () { return fallbackCopyText(text); });
    }
    return Promise.resolve(fallbackCopyText(text));
  }

  document.addEventListener("click", function (event) {
    var target = event.target && event.target.closest ? event.target.closest("[data-goto], [data-zoom], [data-single-board], [data-copy-board]") : null;
    if (!target) return;
    var copyBoard = target.getAttribute("data-copy-board");
    if (copyBoard) {
      var shareUrl = location.origin + location.pathname + "#deck=" + encodeURIComponent(copyBoard);
      var finishCopy = function () {
        var oldHtml = target.innerHTML;
        target.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>';
        target.classList.add("copied");
        setTimeout(function () { target.innerHTML = oldHtml; target.classList.remove("copied"); }, 1300);
      };
      copyTextToClipboard(shareUrl).then(function (ok) {
        if (ok) {
          finishCopy();
        } else {
          var prevTitle = target.getAttribute("title") || "";
          target.setAttribute("title", "${L.copyFailed}");
          setTimeout(function () { target.setAttribute("title", prevTitle); }, 1800);
        }
      });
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
    else if (kind === "spatial") selectSpatial(false, true);
    else if (kind === "board") {
      if (state.view === "deck") { scrollDeckToBoard(id, true); setHash("#deck=" + encodeURIComponent(id)); if (mobileDrawer) mobileDrawer.hidden = true; }
      else selectBoard(id, true);
      if (fromComments && commentsDrawer && window.innerWidth < 900) {
        commentsDrawer.hidden = true;
        if (commentsToggle) commentsToggle.classList.remove("active");
      }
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
  if (navToggle) navToggle.addEventListener("click", toggleSidebar);
  if (commentsToggle && commentsDrawer) commentsToggle.addEventListener("click", toggleComments);
  var commentsClose = document.getElementById("comments-close");
  if (commentsClose && commentsDrawer) commentsClose.addEventListener("click", function () {
    commentsDrawer.hidden = true;
    if (commentsToggle) commentsToggle.classList.remove("active");
  });

  function handleKey(event) {
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    var tag = (event.target && event.target.tagName) || "";
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
    if (event.key === "Escape") {
      var closedOverlay = false;
      if (commentsDrawer && !commentsDrawer.hidden) { commentsDrawer.hidden = true; if (commentsToggle) commentsToggle.classList.remove("active"); closedOverlay = true; }
      if (mobileDrawer && !mobileDrawer.hidden) { mobileDrawer.hidden = true; closedOverlay = true; }
      if (closedOverlay) { event.preventDefault(); return; }
      if (inkState.tool !== "off") { event.preventDefault(); setShareInk("off"); return; }
      if (state.view === "spatial" && spatialStory.active) { event.preventDefault(); exitSpatialStory(); return; }
      if (state.view === "demo") { event.preventDefault(); selectDeck(state.boardId, true); return; }
      return;
    }
    if (event.key === "[") { event.preventDefault(); toggleSidebar(); return; }
    if (event.key === "1") { event.preventDefault(); selectOverview(true); return; }
    if (event.key === "2" && boards.length) { event.preventDefault(); selectDeck(null, true); return; }
    if (event.key === "3" && boards.length) { event.preventDefault(); selectBoard(state.boardId || boards[0].id, true); return; }
    if (event.key === "4" && boards.length) { event.preventDefault(); selectDemo(state.boardId || null, true); return; }
    if (event.key === "5" && boards.length) { event.preventDefault(); selectSpatial(false, true); return; }
    if ((event.key === "s" || event.key === "S") && boards.length) {
      event.preventDefault();
      if (state.view !== "spatial") {
        selectSpatial(false, true);
        if (!spatialStory.active) startSpatialStory();
      } else if (spatialStory.active) {
        exitSpatialStory();
      } else {
        startSpatialStory();
      }
      return;
    }
    if (event.key === "l" || event.key === "L") { event.preventDefault(); toggleShareInk("laser"); return; }
    if (event.key === "d" || event.key === "D") { event.preventDefault(); toggleShareInk("pen"); return; }
    if ((event.key === "c" || event.key === "C") && (inkState.tool !== "off" || inkState.strokes.length)) { event.preventDefault(); clearShareInk(); return; }
    if (state.view === "spatial" && spatialStory.active && (event.key === " " || event.key === "ArrowRight")) { event.preventDefault(); stepSpatialStory(1); return; }
    if (state.view === "spatial" && spatialStory.active && event.key === "ArrowLeft") { event.preventDefault(); stepSpatialStory(-1); return; }
    if (state.view === "spatial" && event.key === "0") { event.preventDefault(); fitSpatial(true); return; }
    if (event.key === "f" && (state.view === "deck" || state.view === "board")) { event.preventDefault(); setZoom(state.zoom === "fit" ? "actual" : "fit"); return; }
    if (event.key === "c" && commentsDrawer) { event.preventDefault(); toggleComments(); return; }
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    if (state.view !== "board" && state.view !== "deck") return;
    event.preventDefault();
    step(event.key === "ArrowRight" ? 1 : -1);
  }
  document.addEventListener("keydown", handleKey);

  function defaultDemoBoardId() {
    for (var i = 0; i < boards.length; i += 1) {
      if (!boards[i].isImage && (boards[i].id === "app" || (boards[i].file && boards[i].file.toLowerCase() === "app.html"))) return boards[i].id;
    }
    for (var j = 0; j < boards.length; j += 1) {
      if (!boards[j].isImage) return boards[j].id;
    }
    return boards[0] ? boards[0].id : null;
  }
  function persistDemoState() {
    try { window.sessionStorage && window.sessionStorage.setItem(demoStorageKey, JSON.stringify(demoState)); } catch (e) {}
  }
  function postDemoMotion(replay) {
    if (!demoFrame || !demoFrame.contentWindow) return;
    try {
      demoFrame.contentWindow.postMessage({ mark: "design-share/1", type: "motion", speed: demoMotion.speed, reduced: demoMotion.reduced, replay: Boolean(replay) }, "*");
    } catch (e) {}
  }
  function syncDemoControls() {
    if (demoBackBtn) demoBackBtn.disabled = demoCursor <= 0;
    if (demoFwdBtn) demoFwdBtn.disabled = demoCursor < 0 || demoCursor >= demoHistory.length - 1;
    if (demoPicker && state.boardId) demoPicker.value = state.boardId;
    if (demoStage) demoStage.classList.toggle("is-phone", demoViewport === "mobile");
    if (demoVpDesk) demoVpDesk.classList.toggle("active", demoViewport === "desktop");
    if (demoVpMob) demoVpMob.classList.toggle("active", demoViewport === "mobile");
    var spdBtns = document.querySelectorAll("[data-demo-speed]");
    for (var i = 0; i < spdBtns.length; i += 1) {
      var v = Number(spdBtns[i].getAttribute("data-demo-speed"));
      spdBtns[i].classList.toggle("active", !demoMotion.reduced && v === demoMotion.speed);
    }
    if (demoReducedBtn) demoReducedBtn.classList.toggle("active", demoMotion.reduced);
  }
  function loadDemoBoard(id, recordHistory) {
    var idx = boardIndex(id);
    if (idx < 0) return;
    var board = boards[idx];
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
      var payload = JSON.stringify({ mode: "demo", state: demoState, motion: demoMotion });
      var encoded = payload.length <= 24000 ? "#dcShare=" + encodeURIComponent(payload) : "#dcShare=" + encodeURIComponent(JSON.stringify({ mode: "demo", motion: demoMotion }));
      var baseSrc = String(board.src || "").split("#")[0];
      demoFrame.setAttribute("data-board-id", board.id);
      demoFrame.name = "dcShare:" + payload;
      demoFrame.src = baseSrc + encoded;
    }
    syncDemoControls();
    markActive();
  }
  function selectDemo(id, pushHash) {
    var targetId = id && boardIndex(id) >= 0 ? id : defaultDemoBoardId();
    if (!targetId) return;
    if (demoPicker && !demoPicker.options.length) {
      for (var i = 0; i < boards.length; i += 1) {
        var opt = document.createElement("option");
        opt.value = boards[i].id;
        opt.textContent = boards[i].title;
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
    if (pushHash) setHash("#demo=" + encodeURIComponent(targetId));
  }
  if (modeDemoBtn) modeDemoBtn.addEventListener("click", function () { selectDemo(state.boardId, true); });
  if (demoBackBtn) demoBackBtn.addEventListener("click", function () { if (demoCursor > 0) { demoCursor -= 1; loadDemoBoard(demoHistory[demoCursor], false); } });
  if (demoFwdBtn) demoFwdBtn.addEventListener("click", function () { if (demoCursor < demoHistory.length - 1) { demoCursor += 1; loadDemoBoard(demoHistory[demoCursor], false); } });
  if (demoPicker) demoPicker.addEventListener("change", function () { loadDemoBoard(demoPicker.value, true); });
  if (demoVpDesk) demoVpDesk.addEventListener("click", function () { demoViewport = "desktop"; syncDemoControls(); });
  if (demoVpMob) demoVpMob.addEventListener("click", function () { demoViewport = "mobile"; syncDemoControls(); });
  var demoSpeedBtns = document.querySelectorAll("[data-demo-speed]");
  for (var si = 0; si < demoSpeedBtns.length; si += 1) {
    (function (btn) {
      btn.addEventListener("click", function () {
        demoMotion.reduced = false;
        demoMotion.speed = Number(btn.getAttribute("data-demo-speed")) || 1;
        syncDemoControls();
        postDemoMotion(false);
      });
    })(demoSpeedBtns[si]);
  }
  if (demoReplayBtn) demoReplayBtn.addEventListener("click", function () { postDemoMotion(true); });
  if (demoReducedBtn) demoReducedBtn.addEventListener("click", function () { demoMotion.reduced = !demoMotion.reduced; syncDemoControls(); postDemoMotion(false); });
  if (demoResetBtn) demoResetBtn.addEventListener("click", function () {
    demoState = {};
    persistDemoState();
    var targetId = state.boardId || defaultDemoBoardId();
    if (demoFrame) demoFrame.src = "about:blank";
    setTimeout(function () { loadDemoBoard(targetId, false); }, 10);
  });
  if (demoCollapseBtn) demoCollapseBtn.addEventListener("click", function () { if (demoCapsule) demoCapsule.hidden = true; if (demoExpand) demoExpand.hidden = false; });
  if (demoExpand) demoExpand.addEventListener("click", function () { if (demoCapsule) demoCapsule.hidden = false; if (demoExpand) demoExpand.hidden = true; });
  if (demoExitBtn) demoExitBtn.addEventListener("click", function () { selectDeck(state.boardId, true); });
  if (demoCopyBtn) {
    demoCopyBtn.addEventListener("click", function () {
      var demoHref = location.href.replace(/index\\.html(?:[?#].*)?$/, "demo.html").replace(/[?#].*$/, "");
      if (!/demo\\.html$/.test(demoHref)) demoHref = demoHref.replace(/\\/?$/, "/demo.html");
      copyTextToClipboard(demoHref).then(function (ok) {
        demoCopyBtn.textContent = ok ? "${L.demoCopied}" : "${L.copyFailed}";
        setTimeout(function () { demoCopyBtn.textContent = "${L.demoCopy}"; }, 1800);
      });
    });
  }

  function bindFrameKeys(targetFrame) {
    var f = targetFrame || frame;
    try { if (f && f.contentWindow) f.contentWindow.addEventListener("keydown", handleKey); } catch (err) { /* opaque frame */ }
  }
  function findSourceFrame(source) {
    if (demoFrame && source === demoFrame.contentWindow) return demoFrame;
    if (frame && source === frame.contentWindow) return frame;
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
    if (payload.type === "demo-exit" && state.view === "demo") {
      selectDeck(state.boardId, true);
      return;
    }
    if (payload.type === "dc-state-update" && payload.state && typeof payload.state === "object" && !Array.isArray(payload.state)) {
      demoState = payload.state;
      persistDemoState();
      return;
    }
    if (payload.type === "nav" && (payload.delta === -1 || payload.delta === 1)) {
      step(payload.delta);
      return;
    }
    if (payload.type === "nav-board" && typeof payload.target === "string") {
      var matchedId = resolveBoardTarget(payload.target);
      if (matchedId) {
        if (state.view === "demo") {
          loadDemoBoard(matchedId, true);
          setHash("#demo=" + encodeURIComponent(matchedId));
        } else if (state.view === "deck") {
          scrollDeckToBoard(matchedId, true, false);
          setHash("#deck=" + encodeURIComponent(matchedId));
        } else if (state.view === "spatial") {
          if (spatialStory.active) {
            var edge = connections.find(function (c) { return c.to === matchedId && spatialStory.revealed[c.from]; });
            revealSpatialStoryNode(matchedId, edge ? edge.id : null);
          } else {
            state.boardId = matchedId;
            markActive();
            focusSpatialNode(matchedId, true);
          }
        } else {
          selectBoard(matchedId, true);
        }
      }
      return;
    }
    if (payload.type === "size" && typeof payload.height === "number" && isFinite(payload.height) && payload.height > 0) {
      var boardId = sourceFrame.getAttribute("data-board-id");
      if (!boardId) return;
      var next = Math.min(24000, Math.max(120, Math.ceil(payload.height)));
      if (measuredHeights[boardId] !== next) {
        measuredHeights[boardId] = next;
        if (state.view === "board" && state.boardId === boardId) layoutBoard();
        if (spatialView.mounted) layoutSpatialNode(boardId);
        if (state.view === "deck") {
          var idx = boardIndex(boardId);
          if (idx >= 0) layoutDeckCard(boards[idx]);
          if (pendingDeckAnchor && Date.now() < pendingDeckAnchorUntil) {
            var anchorCard = findByAttr("data-deck-board", pendingDeckAnchor);
            if (anchorCard && typeof anchorCard.scrollIntoView === "function") {
              suppressSpyUntil = Date.now() + 450;
              anchorCard.scrollIntoView({ behavior: "auto", block: "start" });
            }
          }
        }
      }
    }
  });
  if (demoFrame) {
    demoFrame.addEventListener("load", function () {
      bindFrameKeys(demoFrame);
      postDemoMotion(false);
      try {
        if (demoFrame.contentWindow) {
          demoFrame.contentWindow.postMessage({ mark: "design-share/1", type: "dc-state-sync", state: demoState }, "*");
        }
      } catch (e) {}
    });
  }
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
    var clearAnchor = function () { pendingDeckAnchor = null; };
    deckView.addEventListener("wheel", clearAnchor, { passive: true });
    deckView.addEventListener("touchstart", clearAnchor, { passive: true });
    deckView.addEventListener("pointerdown", clearAnchor, { passive: true });
    var spyRaf = 0;
    deckView.addEventListener("scroll", function () {
      if (deckTopBtn) {
        var shouldHide = deckView.scrollTop < 480;
        if (deckTopBtn.hidden !== shouldHide) deckTopBtn.hidden = shouldHide;
      }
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
  // ---- Offline Presentation Ink (Laser Pointer + Marker Pen) ------------------------------------
  var INK_COLORS = ["#ef4444", "#f59e0b", "#2563eb", "#16a34a"];
  var inkState = { tool: "off", color: INK_COLORS[0], strokes: [], active: null, trail: [], cursor: null, raf: 0, w: 0, h: 0, dpr: 1 };
  var inkCtx = inkCanvas && inkCanvas.getContext ? inkCanvas.getContext("2d") : null;
  function resizeInk() {
    if (!inkCanvas) return;
    var w = Math.max(1, window.innerWidth || 1);
    var h = Math.max(1, window.innerHeight || 1);
    var dpr = Math.min(2, window.devicePixelRatio || 1);
    if (w === inkState.w && h === inkState.h && dpr === inkState.dpr) return;
    inkState.w = w; inkState.h = h; inkState.dpr = dpr;
    inkCanvas.width = Math.round(w * dpr);
    inkCanvas.height = Math.round(h * dpr);
    drawInk();
  }
  function drawInkStroke(s) {
    if (!inkCtx || !s.points.length) return;
    inkCtx.save();
    inkCtx.lineCap = "round"; inkCtx.lineJoin = "round";
    inkCtx.strokeStyle = s.color; inkCtx.lineWidth = s.width; inkCtx.globalAlpha = 0.94;
    inkCtx.beginPath();
    inkCtx.moveTo(s.points[0].x, s.points[0].y);
    for (var i = 1; i < s.points.length; i += 1) inkCtx.lineTo(s.points[i].x, s.points[i].y);
    inkCtx.stroke();
    inkCtx.restore();
  }
  function drawInk() {
    if (!inkCtx) return;
    inkCtx.setTransform(inkState.dpr, 0, 0, inkState.dpr, 0, 0);
    inkCtx.clearRect(0, 0, inkState.w, inkState.h);
    for (var i = 0; i < inkState.strokes.length; i += 1) drawInkStroke(inkState.strokes[i]);
    if (inkState.active) drawInkStroke(inkState.active);
    var now = performance.now();
    var ttl = 880;
    inkState.trail = inkState.trail.filter(function (p) { return now - p.t < ttl; });
    if (inkState.trail.length > 1) {
      inkCtx.save();
      inkCtx.lineCap = "round"; inkCtx.lineJoin = "round";
      for (var j = 1; j < inkState.trail.length; j += 1) {
        var a = inkState.trail[j - 1], b = inkState.trail[j];
        var life = Math.max(0, 1 - (now - b.t) / ttl);
        inkCtx.strokeStyle = "rgba(239,68,68," + (life * 0.34).toFixed(3) + ")";
        inkCtx.lineWidth = Math.max(2, life * 12);
        inkCtx.beginPath(); inkCtx.moveTo(a.x, a.y); inkCtx.lineTo(b.x, b.y); inkCtx.stroke();
        inkCtx.strokeStyle = "rgba(254,226,226," + (life * 0.92).toFixed(3) + ")";
        inkCtx.lineWidth = Math.max(1, life * 3.5);
        inkCtx.beginPath(); inkCtx.moveTo(a.x, a.y); inkCtx.lineTo(b.x, b.y); inkCtx.stroke();
      }
      inkCtx.restore();
    }
    if (inkState.tool === "laser" && inkState.cursor) {
      inkCtx.save();
      var r = inkState.cursor.down ? 8 : 6;
      var g = inkCtx.createRadialGradient(inkState.cursor.x, inkState.cursor.y, 1, inkState.cursor.x, inkState.cursor.y, r * 2.8);
      g.addColorStop(0, "rgba(255,255,255,0.98)");
      g.addColorStop(0.28, "rgba(239,68,68,0.95)");
      g.addColorStop(0.6, "rgba(239,68,68,0.32)");
      g.addColorStop(1, "rgba(239,68,68,0)");
      inkCtx.fillStyle = g;
      inkCtx.beginPath(); inkCtx.arc(inkState.cursor.x, inkState.cursor.y, r * 2.8, 0, Math.PI * 2); inkCtx.fill();
      inkCtx.restore();
    }
    if (inkState.trail.length > 0) inkState.raf = requestAnimationFrame(drawInk);
    else inkState.raf = 0;
  }
  function syncInkButtons() {
    var btns = document.querySelectorAll("[data-ink-toggle]");
    for (var i = 0; i < btns.length; i += 1) {
      btns[i].classList.toggle("active", btns[i].getAttribute("data-ink-toggle") === inkState.tool);
    }
    var clears = document.querySelectorAll("[data-ink-clear]");
    for (var j = 0; j < clears.length; j += 1) clears[j].hidden = inkState.strokes.length === 0;
    if (state.view === "spatial") renderSpatialBar();
  }
  function setShareInk(next) {
    inkState.tool = next;
    inkState.active = null;
    if (next !== "laser") inkState.cursor = null;
    if (inkCanvas) {
      inkCanvas.style.pointerEvents = next === "off" ? "none" : "auto";
      inkCanvas.style.cursor = next === "laser" ? "none" : next === "pen" ? "crosshair" : "default";
    }
    drawInk();
    syncInkButtons();
  }
  function toggleShareInk(t) { setShareInk(inkState.tool === t ? "off" : t); }
  function clearShareInk() { inkState.strokes = []; inkState.active = null; inkState.trail = []; drawInk(); syncInkButtons(); }
  if (inkCanvas) {
    resizeInk();
    window.addEventListener("resize", resizeInk);
    inkCanvas.addEventListener("pointerdown", function (ev) {
      if (inkState.tool === "off" || ev.button !== 0) return;
      ev.preventDefault();
      var pt = { x: ev.clientX, y: ev.clientY };
      if (inkState.tool === "laser") {
        inkState.cursor = { x: pt.x, y: pt.y, down: true };
        inkState.trail.push({ x: pt.x, y: pt.y, t: performance.now() });
        if (!inkState.raf) inkState.raf = requestAnimationFrame(drawInk);
        return;
      }
      inkState.active = { color: inkState.color, width: 3.2, points: [pt] };
      drawInk();
    });
    inkCanvas.addEventListener("pointermove", function (ev) {
      if (inkState.tool === "off") return;
      var pt = { x: ev.clientX, y: ev.clientY };
      if (inkState.tool === "laser") {
        inkState.cursor = { x: pt.x, y: pt.y, down: (ev.buttons & 1) === 1 };
        inkState.trail.push({ x: pt.x, y: pt.y, t: performance.now() });
        if (!inkState.raf) inkState.raf = requestAnimationFrame(drawInk);
        return;
      }
      if (!inkState.active) return;
      inkState.active.points.push(pt);
      drawInk();
    });
    function finishInkStroke() {
      if (inkState.tool === "laser") { if (inkState.cursor) inkState.cursor.down = false; return; }
      if (!inkState.active) return;
      inkState.strokes.push(inkState.active);
      inkState.active = null;
      drawInk();
      syncInkButtons();
    }
    inkCanvas.addEventListener("pointerup", finishInkStroke);
    inkCanvas.addEventListener("pointercancel", finishInkStroke);
  }
  document.addEventListener("click", function (ev) {
    var tBtn = ev.target && ev.target.closest ? ev.target.closest("[data-ink-toggle]") : null;
    if (tBtn) { toggleShareInk(tBtn.getAttribute("data-ink-toggle")); return; }
    var cBtn = ev.target && ev.target.closest ? ev.target.closest("[data-ink-clear]") : null;
    if (cBtn) { clearShareInk(); return; }
  });

  // ---- Infinite Spatial Whiteboard + Progressive Storytelling (reveal-next tour) ---------------
  var spatialView = { x: 48, y: 64, zoom: 0.55, animRaf: 0, mounted: false, drag: null };
  var spatialNodes = Object.create(null);
  var spatialRects = Object.create(null);
  var spatialStory = { active: false, immersive: false, seq: [], visited: [], cursor: 0, revealed: Object.create(null), newestEdgeId: null };

  function computeShareStoryOrder() {
    var ids = boards.map(function (b) { return b.id; });
    var valid = Object.create(null);
    for (var i = 0; i < ids.length; i += 1) valid[ids[i]] = true;
    var out = [], seen = Object.create(null);
    for (var j = 0; j < explicitStoryOrder.length; j += 1) {
      var id = explicitStoryOrder[j];
      if (valid[id] && !seen[id]) { seen[id] = true; out.push(id); }
    }
    if (connections.length && out.length < ids.length) {
      var adj = Object.create(null), deg = Object.create(null);
      for (var k = 0; k < ids.length; k += 1) { adj[ids[k]] = []; deg[ids[k]] = 0; }
      for (var c = 0; c < connections.length; c += 1) {
        var e = connections[c];
        if (valid[e.from] && valid[e.to]) { adj[e.from].push(e.to); deg[e.to] += 1; }
      }
      var q = ids.filter(function (id) { return !seen[id] && deg[id] === 0; });
      if (!q.length) { var first = ids.find(function (id) { return !seen[id]; }); if (first) q.push(first); }
      while (q.length) {
        var cur = q.shift();
        if (seen[cur]) continue;
        seen[cur] = true; out.push(cur);
        for (var n = 0; n < adj[cur].length; n += 1) if (!seen[adj[cur][n]]) q.push(adj[cur][n]);
      }
    }
    for (var m = 0; m < ids.length; m += 1) if (!seen[ids[m]]) { seen[ids[m]] = true; out.push(ids[m]); }
    return out;
  }
  function applySpatialTransform() {
    if (!spatialWorld) return;
    spatialWorld.style.transform = "translate(" + spatialView.x + "px," + spatialView.y + "px) scale(" + spatialView.zoom + ")";
    var showLbl = spatialView.zoom >= 0.18;
    for (var i = 0; i < boards.length; i += 1) {
      var node = spatialNodes[boards[i].id];
      if (node && node.label) {
        node.label.style.transform = "scale(" + (showLbl ? (1 / spatialView.zoom) : 1) + ")";
        node.label.style.opacity = showLbl ? "1" : "0";
      }
    }
  }
  function animateSpatialTo(target, animate) {
    if (spatialView.animRaf) { cancelAnimationFrame(spatialView.animRaf); spatialView.animRaf = 0; }
    var reduced = typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (!animate || reduced) {
      spatialView.x = target.x; spatialView.y = target.y; spatialView.zoom = target.zoom;
      applySpatialTransform();
      return;
    }
    var sx = spatialView.x, sy = spatialView.y, sz = spatialView.zoom, t0 = performance.now(), dur = 400;
    function tick(now) {
      var p = Math.min(1, (now - t0) / dur);
      var ease = 1 - Math.pow(1 - p, 3);
      spatialView.x = sx + (target.x - sx) * ease;
      spatialView.y = sy + (target.y - sy) * ease;
      spatialView.zoom = sz + (target.zoom - sz) * ease;
      applySpatialTransform();
      if (p < 1) spatialView.animRaf = requestAnimationFrame(tick);
      else spatialView.animRaf = 0;
    }
    spatialView.animRaf = requestAnimationFrame(tick);
  }
  function spatialBounds() {
    var minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (var i = 0; i < boards.length; i += 1) {
      var r = spatialRects[boards[i].id];
      if (!r) continue;
      if (r.x < minX) minX = r.x;
      if (r.y - 44 < minY) minY = r.y - 44;
      if (r.x + r.width > maxX) maxX = r.x + r.width;
      if (r.y + r.height > maxY) maxY = r.y + r.height;
    }
    return isFinite(minX) ? { x: minX, y: minY, width: Math.max(1, maxX - minX), height: Math.max(1, maxY - minY) } : { x: 0, y: 0, width: 1200, height: 800 };
  }
  function fitSpatial(animate) {
    if (!spatialStage) return;
    var rect = spatialStage.getBoundingClientRect();
    var vw = Math.max(320, rect.width || window.innerWidth), vh = Math.max(320, rect.height || window.innerHeight);
    var b = spatialBounds(), pad = 64;
    var z = Math.max(0.08, Math.min(1, Math.min((vw - pad * 2) / b.width, (vh - pad * 2) / b.height)));
    animateSpatialTo({ zoom: z, x: (vw - b.width * z) / 2 - b.x * z, y: (vh - b.height * z) / 2 - b.y * z }, animate);
  }
  function focusSpatialNode(id, animate) {
    if (!spatialStage || !spatialRects[id]) return;
    var rect = spatialStage.getBoundingClientRect();
    var vw = Math.max(320, rect.width || window.innerWidth), vh = Math.max(320, rect.height || window.innerHeight);
    var r = spatialRects[id], padX = 76, padY = 88;
    var z = Math.max(0.24, Math.min(1.05, Math.min((vw - padX * 2) / r.width, (vh - padY * 2) / Math.min(r.height, 920))));
    animateSpatialTo({ zoom: z, x: (vw - r.width * z) / 2 - r.x * z, y: Math.max(44, (vh - Math.min(r.height, 920) * z) / 2) - r.y * z }, animate);
  }
  function renderSpatialEdges() {
    if (!spatialEdges) return;
    var NS = "http://www.w3.org/2000/svg";
    while (spatialEdges.firstChild) spatialEdges.removeChild(spatialEdges.firstChild);
    var activeId = spatialStory.active ? spatialStory.visited[spatialStory.cursor] : null;
    for (var bi = 0; bi < boards.length; bi += 1) {
      var bid = boards[bi].id, nd = spatialNodes[bid];
      if (!nd) continue;
      nd.el.classList.toggle("is-hidden", spatialStory.active && !spatialStory.revealed[bid]);
      nd.el.classList.toggle("is-active", spatialStory.active && bid === activeId);
    }
    if (!connections.length) return;
    var COLORS = { default: "#64748b", accent: "#2563eb", success: "#16a34a", danger: "#dc2626" };
    var defs = document.createElementNS(NS, "defs");
    Object.keys(COLORS).forEach(function (k) {
      var mk = document.createElementNS(NS, "marker");
      mk.setAttribute("id", "sp-arrow-" + k); mk.setAttribute("viewBox", "0 0 12 12");
      mk.setAttribute("refX", "10"); mk.setAttribute("refY", "6"); mk.setAttribute("markerWidth", "10"); mk.setAttribute("markerHeight", "10"); mk.setAttribute("orient", "auto-start-reverse");
      var p = document.createElementNS(NS, "path"); p.setAttribute("d", "M 1 1.5 L 10.5 6 L 1 10.5 z"); p.setAttribute("fill", COLORS[k]);
      mk.appendChild(p); defs.appendChild(mk);
    });
    spatialEdges.appendChild(defs);
    function anchorOf(r, side) {
      if (side === "left") return { x: r.x, y: r.y + r.height / 2, nx: -1, ny: 0 };
      if (side === "top") return { x: r.x + r.width / 2, y: r.y, nx: 0, ny: -1 };
      if (side === "bottom") return { x: r.x + r.width / 2, y: r.y + r.height, nx: 0, ny: 1 };
      return { x: r.x + r.width, y: r.y + r.height / 2, nx: 1, ny: 0 };
    }
    for (var ci = 0; ci < connections.length; ci += 1) {
      var conn = connections[ci], fr = spatialRects[conn.from], tr = spatialRects[conn.to];
      if (!fr || !tr) continue;
      var bothRev = !spatialStory.active || (spatialStory.revealed[conn.from] && spatialStory.revealed[conn.to]);
      var isHint = spatialStory.active && conn.from === activeId && !spatialStory.revealed[conn.to];
      if (spatialStory.active && !bothRev && !isHint) continue;
      var dx = (tr.x + tr.width / 2) - (fr.x + fr.width / 2), dy = (tr.y + tr.height / 2) - (fr.y + fr.height / 2);
      var sPort = Math.abs(dx) >= Math.abs(dy) * 0.72 ? (dx >= 0 ? "right" : "left") : (dy >= 0 ? "bottom" : "top");
      var ePort = Math.abs(dx) >= Math.abs(dy) * 0.72 ? (dx >= 0 ? "left" : "right") : (dy >= 0 ? "top" : "bottom");
      if (conn.fromPort && conn.fromPort !== "auto") sPort = conn.fromPort;
      if (conn.toPort && conn.toPort !== "auto") ePort = conn.toPort;
      var p1 = anchorOf(fr, sPort), p2 = anchorOf(tr, ePort);
      var dist = Math.hypot(p2.x - p1.x, p2.y - p1.y), tension = Math.min(260, Math.max(64, dist * 0.36));
      var c1x = p1.x + p1.nx * tension, c1y = p1.y + p1.ny * tension, c2x = p2.x + p2.nx * tension, c2y = p2.y + p2.ny * tension;
      var d = "M " + p1.x.toFixed(1) + " " + p1.y.toFixed(1) + " C " + c1x.toFixed(1) + " " + c1y.toFixed(1) + ", " + c2x.toFixed(1) + " " + c2y.toFixed(1) + ", " + p2.x.toFixed(1) + " " + p2.y.toFixed(1);
      var mx = 0.125 * p1.x + 0.375 * c1x + 0.375 * c2x + 0.125 * p2.x;
      var my = 0.125 * p1.y + 0.375 * c1y + 0.375 * c2y + 0.125 * p2.y;
      var cKey = conn.color && COLORS[conn.color] ? conn.color : "default", stroke = COLORS[cKey];
      var g = document.createElementNS(NS, "g");
      g.setAttribute("class", "spatial-edge");
      (function (toId, edgeId) {
        g.addEventListener("click", function (ev) {
          ev.stopPropagation();
          if (spatialStory.active) revealSpatialStoryNode(toId, edgeId);
          else focusSpatialNode(toId, true);
        });
      })(conn.to, conn.id);
      var hit = document.createElementNS(NS, "path");
      hit.setAttribute("d", d); hit.setAttribute("fill", "none"); hit.setAttribute("stroke", "transparent"); hit.setAttribute("stroke-width", "24");
      g.appendChild(hit);
      var path = document.createElementNS(NS, "path");
      path.setAttribute("d", d); path.setAttribute("fill", "none"); path.setAttribute("stroke", stroke);
      path.setAttribute("stroke-width", conn.style === "emphasis" ? "3.5" : "2.4"); path.setAttribute("stroke-linecap", "round");
      path.setAttribute("marker-end", "url(#sp-arrow-" + cKey + ")");
      if (conn.style === "dashed" || isHint) path.setAttribute("stroke-dasharray", "8 6");
      if (isHint) path.setAttribute("opacity", "0.52");
      if (conn.id === spatialStory.newestEdgeId && conn.style !== "dashed") {
        var est = Math.max(120, Math.round(dist * 1.25));
        path.setAttribute("stroke-dasharray", String(est)); path.setAttribute("stroke-dashoffset", String(est));
        path.style.setProperty("--sp-edge-len", String(est)); path.classList.add("spatial-edge-draw");
      }
      g.appendChild(path);
      if (conn.label) {
        var tw = Math.min(220, Math.max(48, conn.label.length * 13 + 22));
        var box = document.createElementNS(NS, "rect");
        box.setAttribute("x", String(mx - tw / 2)); box.setAttribute("y", String(my - 14)); box.setAttribute("width", String(tw)); box.setAttribute("height", "28"); box.setAttribute("rx", "14");
        box.setAttribute("fill", "#ffffff"); box.setAttribute("stroke", stroke); box.setAttribute("stroke-width", "1.5");
        g.appendChild(box);
        var txt = document.createElementNS(NS, "text");
        txt.setAttribute("x", String(mx)); txt.setAttribute("y", String(my + 4)); txt.setAttribute("text-anchor", "middle");
        txt.setAttribute("fill", "#111827"); txt.setAttribute("font-size", "12"); txt.setAttribute("font-weight", "600");
        txt.textContent = conn.label;
        g.appendChild(txt);
      }
      spatialEdges.appendChild(g);
    }
  }
  function revealSpatialStoryNode(id, edgeId) {
    spatialStory.revealed[id] = true;
    spatialStory.newestEdgeId = edgeId || null;
    var exIdx = spatialStory.visited.indexOf(id);
    if (exIdx >= 0 && exIdx <= spatialStory.cursor) spatialStory.cursor = exIdx;
    else { spatialStory.visited = spatialStory.visited.slice(0, spatialStory.cursor + 1).concat([id]); spatialStory.cursor = spatialStory.visited.length - 1; }
    renderSpatialEdges();
    renderSpatialBar();
    focusSpatialNode(id, true);
  }
  function stepSpatialStory(delta) {
    if (!spatialStory.active) return;
    if (delta < 0) {
      if (spatialStory.cursor <= 0) return;
      spatialStory.cursor -= 1; spatialStory.newestEdgeId = null;
      renderSpatialEdges(); renderSpatialBar();
      focusSpatialNode(spatialStory.visited[spatialStory.cursor], true);
      return;
    }
    if (spatialStory.cursor < spatialStory.visited.length - 1) {
      spatialStory.cursor += 1; spatialStory.newestEdgeId = null;
      renderSpatialEdges(); renderSpatialBar();
      focusSpatialNode(spatialStory.visited[spatialStory.cursor], true);
      return;
    }
    var curId = spatialStory.visited[spatialStory.cursor];
    var out = connections.filter(function (c) { return c.from === curId && !spatialStory.revealed[c.to]; });
    if (out.length) { revealSpatialStoryNode(out[0].to, out[0].id); return; }
    var nextId = spatialStory.seq.find(function (id) { return !spatialStory.revealed[id]; });
    if (nextId) {
      var edge = connections.find(function (c) { return c.to === nextId && spatialStory.revealed[c.from]; });
      revealSpatialStoryNode(nextId, edge ? edge.id : null);
    } else {
      fitSpatial(true);
    }
  }
  function startSpatialStory() {
    spatialStory.seq = computeShareStoryOrder();
    if (!spatialStory.seq.length) return;
    spatialStory.active = true;
    spatialStory.revealed = Object.create(null);
    spatialStory.revealed[spatialStory.seq[0]] = true;
    spatialStory.visited = [spatialStory.seq[0]];
    spatialStory.cursor = 0;
    spatialStory.newestEdgeId = null;
    renderSpatialEdges();
    renderSpatialBar();
    focusSpatialNode(spatialStory.seq[0], true);
  }
  function exitSpatialStory() {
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
  function renderSpatialBar() {
    if (!spatialBar) return;
    while (spatialBar.firstChild) spatialBar.removeChild(spatialBar.firstChild);
    function mkBtn(label, cls, onClick, disabled) {
      var b = document.createElement("button");
      b.type = "button"; b.className = "demo-btn" + (cls ? " " + cls : "");
      b.textContent = label; b.disabled = Boolean(disabled);
      b.addEventListener("click", onClick);
      return b;
    }
    function mkSep() { var s = document.createElement("span"); s.className = "demo-sep"; return s; }
    if (!spatialStory.active) {
      spatialBar.appendChild(mkBtn("${L.spatialStoryStart}", "active", startSpatialStory, false));
      spatialBar.appendChild(mkBtn("${L.spatialStoryFit}", "", function () { fitSpatial(true); }, false));
    } else {
      var curId = spatialStory.visited[spatialStory.cursor] || spatialStory.seq[0];
      var curBoard = boards[boardIndex(curId)];
      var revCount = Object.keys(spatialStory.revealed).length;
      spatialBar.appendChild(mkBtn("‹ ${L.spatialStoryPrev}", "", function () { stepSpatialStory(-1); }, spatialStory.cursor <= 0));
      var posSpan = document.createElement("span");
      posSpan.style.cssText = "font:600 12px/1 var(--t-font-sans);padding:0 6px;color:var(--t-text-primary);max-width:220px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;";
      posSpan.textContent = revCount + "/" + spatialStory.seq.length + " · " + (curBoard ? curBoard.title : curId);
      spatialBar.appendChild(posSpan);
      var outgoing = connections.filter(function (c) { return c.from === curId; });
      if (outgoing.length >= 2) {
        for (var i = 0; i < Math.min(3, outgoing.length); i += 1) {
          (function (edge) {
            var tb = boards[boardIndex(edge.to)];
            var lbl = edge.label || (tb ? tb.title : edge.to);
            spatialBar.appendChild(mkBtn("${L.spatialBranchPrefix}: " + lbl + " ›", "active", function () { revealSpatialStoryNode(edge.to, edge.id); }, false));
          })(outgoing[i]);
        }
      } else {
        var hasMore = revCount < spatialStory.seq.length || spatialStory.cursor < spatialStory.visited.length - 1;
        spatialBar.appendChild(mkBtn((hasMore ? "${L.spatialStoryNext}" : "${L.spatialStoryFit}") + " ›", "active", function () { stepSpatialStory(1); }, false));
      }
      spatialBar.appendChild(mkSep());
      spatialBar.appendChild(mkBtn("${L.spatialStoryFit}", "", function () { fitSpatial(true); }, false));
      spatialBar.appendChild(mkBtn("${L.spatialStoryReset}", "", startSpatialStory, false));
      spatialBar.appendChild(mkBtn("${L.spatialStoryExit}", "", exitSpatialStory, false));
    }
    spatialBar.appendChild(mkSep());
    spatialBar.appendChild(mkBtn("${L.inkLaser}", inkState.tool === "laser" ? "active" : "", function () { toggleShareInk("laser"); }, false));
    spatialBar.appendChild(mkBtn("${L.inkPen}", inkState.tool === "pen" ? "active" : "", function () { toggleShareInk("pen"); }, false));
    if (inkState.tool === "pen") {
      for (var ci = 0; ci < INK_COLORS.length; ci += 1) {
        (function (hex) {
          var d = document.createElement("button");
          d.type = "button"; d.className = "ink-dot" + (inkState.color === hex ? " active" : "");
          d.style.backgroundColor = hex;
          d.addEventListener("click", function () { inkState.color = hex; renderSpatialBar(); });
          spatialBar.appendChild(d);
        })(INK_COLORS[ci]);
      }
    }
    if (inkState.strokes.length) spatialBar.appendChild(mkBtn("${L.inkClear}", "", clearShareInk, false));
  }
  function layoutSpatialNode(boardId) {
    var node = spatialNodes[boardId];
    var rect = spatialRects[boardId];
    if (!node || !rect) return;
    var idx = boardIndex(boardId);
    if (idx < 0) return;
    var b = boards[idx];
    var baseH = b.height || (rect.width <= 520 ? 844 : 720);
    var measured = measuredHeights[boardId] || 0;
    var nextH = Math.min(24000, Math.max(baseH, measured));
    if (rect.height !== nextH) {
      rect.height = nextH;
      node.el.style.height = nextH + "px";
      renderSpatialEdges();
    }
  }
  function mountSpatialOnce() {
    if (spatialView.mounted || !spatialWorld || !spatialStage) return;
    spatialView.mounted = true;
    var cursorX = 0;
    for (var i = 0; i < boards.length; i += 1) {
      var b = boards[i];
      var bw = b.width || 1100;
      var baseH = b.height || (bw <= 520 ? 844 : 720);
      var bh = Math.min(24000, Math.max(baseH, measuredHeights[b.id] || 0));
      var bx = typeof b.x === "number" ? b.x : cursorX;
      var by = typeof b.y === "number" ? b.y : 64;
      cursorX = Math.max(cursorX, bx + bw + 180);
      spatialRects[b.id] = { x: bx, y: by, width: bw, height: bh };
      var wrap = document.createElement("div");
      wrap.className = "spatial-node";
      wrap.style.left = bx + "px"; wrap.style.top = by + "px"; wrap.style.width = bw + "px"; wrap.style.height = bh + "px";
      var lbl = document.createElement("div");
      lbl.className = "spatial-node-label";
      lbl.textContent = b.title;
      (function (bid) { lbl.addEventListener("click", function (ev) { ev.stopPropagation(); focusSpatialNode(bid, true); }); })(b.id);
      wrap.appendChild(lbl);
      if (b.isImage) {
        var img = document.createElement("img");
        img.className = "spatial-node-img";
        img.alt = b.title;
        img.src = b.src;
        img.setAttribute("data-board-id", b.id);
        (function (bid, boardMeta, imgEl, nodeWrap, nodeWidth) {
          imgEl.addEventListener("load", function () {
            if (!boardMeta.height && imgEl.naturalWidth > 0 && imgEl.naturalHeight > 0) {
              var nextH = Math.min(24000, Math.max(120, Math.round(nodeWidth * (imgEl.naturalHeight / imgEl.naturalWidth))));
              measuredHeights[bid] = nextH;
              if (spatialRects[bid] && spatialRects[bid].height !== nextH) {
                spatialRects[bid].height = nextH;
                nodeWrap.style.height = nextH + "px";
                renderSpatialEdges();
              }
            }
          });
        })(b.id, b, img, wrap, bw);
        wrap.appendChild(img);
        spatialWorld.appendChild(wrap);
        spatialNodes[b.id] = { el: wrap, label: lbl, iframe: null, image: img };
      } else {
        var ifr = document.createElement("iframe");
        ifr.setAttribute("sandbox", "allow-scripts");
        ifr.setAttribute("data-board-id", b.id);
        ifr.title = b.title;
        ifr.src = b.src;
        (function (sf) {
          sf.addEventListener("load", function () { bindFrameKeys(sf); requestFrameSize(sf); });
        })(ifr);
        wrap.appendChild(ifr);
        spatialWorld.appendChild(wrap);
        spatialNodes[b.id] = { el: wrap, label: lbl, iframe: ifr, image: null };
      }
    }
    spatialStage.addEventListener("wheel", function (ev) {
      ev.preventDefault();
      var rect = spatialStage.getBoundingClientRect();
      var px = ev.clientX - rect.left, py = ev.clientY - rect.top;
      if (ev.ctrlKey || ev.metaKey || Math.abs(ev.deltaY) > 0 && Math.abs(ev.deltaX) === 0) {
        var factor = Math.exp(-Math.max(-60, Math.min(60, ev.deltaY)) * 0.008);
        var nextZ = Math.max(0.08, Math.min(3, spatialView.zoom * factor));
        var wx = (px - spatialView.x) / spatialView.zoom, wy = (py - spatialView.y) / spatialView.zoom;
        spatialView.zoom = nextZ; spatialView.x = px - wx * nextZ; spatialView.y = py - wy * nextZ;
      } else {
        spatialView.x -= ev.deltaX; spatialView.y -= ev.deltaY;
      }
      applySpatialTransform();
    }, { passive: false });
    spatialStage.addEventListener("pointerdown", function (ev) {
      if (ev.button !== 0 && ev.button !== 1) return;
      if (ev.target && ev.target.closest && ev.target.closest(".spatial-node-label, .spatial-edge")) return;
      spatialView.drag = { x: ev.clientX, y: ev.clientY, vx: spatialView.x, vy: spatialView.y, id: ev.pointerId };
      spatialStage.classList.add("is-dragging"); spatialWorld.classList.add("is-dragging");
      if (spatialStage.setPointerCapture) try { spatialStage.setPointerCapture(ev.pointerId); } catch (e) {}
    });
    spatialStage.addEventListener("pointermove", function (ev) {
      if (!spatialView.drag || ev.pointerId !== spatialView.drag.id) return;
      spatialView.x = spatialView.drag.vx + ev.clientX - spatialView.drag.x;
      spatialView.y = spatialView.drag.vy + ev.clientY - spatialView.drag.y;
      applySpatialTransform();
    });
    function endSpatialDrag(ev) {
      if (!spatialView.drag || ev.pointerId !== spatialView.drag.id) return;
      spatialView.drag = null;
      spatialStage.classList.remove("is-dragging"); spatialWorld.classList.remove("is-dragging");
    }
    spatialStage.addEventListener("pointerup", endSpatialDrag);
    spatialStage.addEventListener("pointercancel", endSpatialDrag);
  }
  function selectSpatial(immersive, pushHash) {
    if (!boards.length) return;
    mountSpatialOnce();
    spatialStory.immersive = Boolean(immersive);
    if (spatialStory.immersive) document.body.setAttribute("data-spatial-immersive", "true");
    else document.body.removeAttribute("data-spatial-immersive");
    showView("spatial");
    if (pushHash) setHash("#spatial");
    if (immersive || connections.length) startSpatialStory();
    else { spatialStory.active = false; renderSpatialEdges(); renderSpatialBar(); fitSpatial(false); }
  }

  window.addEventListener("resize", function () { layoutBoard(); layoutDeck(); });
  window.addEventListener("hashchange", function () { routeFromHash(); });
  function routeFromHash() {
    var hash = (location.hash || "").replace(/^#/, "");
    if (hash === "spatial") { selectSpatial(false, false); return true; }
    if (hash === "demo") {
      if (connections.length) selectSpatial(true, false);
      else selectDemo(null, false);
      return true;
    }
    if (hash.indexOf("demo=") === 0) {
      var demoBoard = decodeURIComponent(hash.slice(5));
      if (boardIndex(demoBoard) >= 0) { selectDemo(demoBoard, false); return true; }
    }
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
  var initialModeParam = "";
  try { initialModeParam = new URLSearchParams(location.search).get("mode") || ""; } catch (e) {}
  if (!routeFromHash()) {
    if (initialModeParam === "spatial" && boards.length >= 1) selectSpatial(false, false);
    else if (initialModeParam === "demo" && boards.length >= 1) {
      if (connections.length) selectSpatial(true, false);
      else selectDemo(null, false);
    }
    else if (boards.length >= 1) selectDeck(null, false);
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
