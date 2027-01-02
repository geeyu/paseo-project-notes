import { Lexer, type Token, type Tokens } from "marked";
import { buildSrcdocBootScript } from "../canvas/boot-script";
import { PROTOCOL_MARK } from "../canvas/runtime-constants";
import { deriveShareStatus } from "../canvas/workflow-presenter";
import { isRawInternalId, sanitizeDisplayTitle, shortEntityTag } from "../display-labels";
import { escapeHtml } from "../html-utils";
import type { ExportSnapshot, ReportArtboard, ReportDesign, ReportStage } from "../report";

const MAX_MD_BLOCK_DEPTH = 16;

function sanitizeShareMarkdownUrl(raw: string): string | null {
  const trimmed = raw.trim().replace(/^<|>$/g, "").trim();
  if (!trimmed || /[\u0000-\u001f\u007f\\]/.test(trimmed)) return null;
  if (trimmed.startsWith("#") || trimmed.startsWith("/") || trimmed.startsWith("./") || trimmed.startsWith("../")) {
    if (trimmed.startsWith("//")) return null;
    return trimmed;
  }
  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(trimmed);
  if (schemeMatch) {
    const scheme = schemeMatch[1]!.toLowerCase();
    if (scheme === "http" || scheme === "https" || scheme === "mailto") return trimmed;
    return null;
  }
  return trimmed;
}

function renderPrerenderInlineTokens(tokens: readonly Token[] | undefined, fallback = ""): string {
  if (!tokens?.length) return escapeHtml(fallback);
  let out = "";
  for (const token of tokens) {
    switch (token.type) {
      case "strong": {
        const strong = token as Tokens.Strong;
        out += `<strong>${renderPrerenderInlineTokens(strong.tokens, strong.text)}</strong>`;
        break;
      }
      case "em": {
        const em = token as Tokens.Em;
        out += `<em>${renderPrerenderInlineTokens(em.tokens, em.text)}</em>`;
        break;
      }
      case "del": {
        const del = token as Tokens.Del;
        out += `<del>${renderPrerenderInlineTokens(del.tokens, del.text)}</del>`;
        break;
      }
      case "codespan": {
        const code = token as Tokens.Codespan;
        out += `<code>${escapeHtml(code.text)}</code>`;
        break;
      }
      case "link": {
        const link = token as Tokens.Link;
        const safeUrl = sanitizeShareMarkdownUrl(link.href ?? "");
        const inner = renderPrerenderInlineTokens(link.tokens, link.text || "");
        if (!safeUrl) {
          out += inner;
          break;
        }
        const attrs = /^https?:/i.test(safeUrl) ? ' target="_blank" rel="noopener noreferrer"' : "";
        out += `<a href="${escapeHtml(safeUrl)}"${attrs}>${inner}</a>`;
        break;
      }
      case "image": {
        const img = token as Tokens.Image;
        out += escapeHtml(img.text || "");
        break;
      }
      case "br":
        out += "<br>";
        break;
      case "escape":
        out += escapeHtml((token as Tokens.Escape).text);
        break;
      case "html":
        out += escapeHtml(token.raw);
        break;
      case "text": {
        const text = token as Tokens.Text;
        if (text.tokens?.length) out += renderPrerenderInlineTokens(text.tokens, text.text);
        else out += escapeHtml(text.text);
        break;
      }
      default: {
        const raw = "text" in token && typeof token.text === "string" ? token.text : token.raw;
        out += escapeHtml(raw);
        break;
      }
    }
  }
  return out;
}

function renderPrerenderListItem(item: Tokens.ListItem, depth: number): string {
  const checkbox = item.task ? `<input type="checkbox" disabled${item.checked ? " checked" : ""}> ` : "";
  const parts: string[] = [];
  for (const child of item.tokens) {
    if (child.type === "checkbox" || child.type === "space") continue;
    if (child.type === "text") {
      const text = child as Tokens.Text;
      parts.push(renderPrerenderInlineTokens(text.tokens, text.text));
    } else if (child.type === "paragraph" && !item.loose) {
      const para = child as Tokens.Paragraph;
      parts.push(renderPrerenderInlineTokens(para.tokens, para.text));
    } else {
      const rendered = renderPrerenderBlockToken(child, depth + 1);
      if (rendered) parts.push(rendered);
    }
  }
  return `<li>${checkbox}${parts.join("")}</li>`;
}

function renderPrerenderBlockToken(token: Token, depth: number): string {
  switch (token.type) {
    case "space":
      return "";
    case "heading": {
      const heading = token as Tokens.Heading;
      const level = Math.min(6, Math.max(1, heading.depth));
      return `<h${level}>${renderPrerenderInlineTokens(heading.tokens, heading.text)}</h${level}>`;
    }
    case "paragraph": {
      const para = token as Tokens.Paragraph;
      return `<p>${renderPrerenderInlineTokens(para.tokens, para.text)}</p>`;
    }
    case "hr":
      return "<hr>";
    case "code": {
      const code = token as Tokens.Code;
      const lang = (code.lang ?? "").trim().split(/\s+/)[0] ?? "";
      const langClass = /^[a-zA-Z0-9_+-]+$/.test(lang) ? ` class="language-${escapeHtml(lang)}"` : "";
      return `<pre><code${langClass}>${escapeHtml(code.text)}</code></pre>`;
    }
    case "blockquote": {
      const quote = token as Tokens.Blockquote;
      if (depth >= MAX_MD_BLOCK_DEPTH) {
        const flat = quote.text.trim();
        return `<p>${renderPrerenderInlineTokens(Lexer.lexInline(flat, { gfm: true, breaks: true }), flat)}</p>`;
      }
      return `<blockquote>${renderPrerenderBlockTokens(quote.tokens, depth + 1)}</blockquote>`;
    }
    case "table": {
      const table = token as Tokens.Table;
      const ths = table.header.map((cell, c) => {
        const align = table.align[c] ?? cell.align;
        const style = align ? ` style="text-align:${align}"` : "";
        return `<th${style}>${renderPrerenderInlineTokens(cell.tokens, cell.text)}</th>`;
      });
      const rows = table.rows.map((row) => {
        const tds = row.map((cell, c) => {
          const align = table.align[c] ?? cell.align;
          const style = align ? ` style="text-align:${align}"` : "";
          return `<td${style}>${renderPrerenderInlineTokens(cell.tokens, cell.text)}</td>`;
        });
        return `<tr>${tds.join("")}</tr>`;
      });
      return `<table><thead><tr>${ths.join("")}</tr></thead><tbody>${rows.join("")}</tbody></table>`;
    }
    case "list": {
      const list = token as Tokens.List;
      if (depth >= MAX_MD_BLOCK_DEPTH) {
        const plain = list.items
          .map((item) => {
            const text = item.text.trim();
            return `<li>${renderPrerenderInlineTokens(Lexer.lexInline(text, { gfm: true, breaks: true }), text)}</li>`;
          })
          .join("");
        return list.ordered ? `<ol>${plain}</ol>` : `<ul>${plain}</ul>`;
      }
      const items = list.items.map((item) => renderPrerenderListItem(item, depth)).join("");
      if (list.ordered) {
        const startAttr = typeof list.start === "number" && list.start !== 1 ? ` start="${list.start}"` : "";
        return `<ol${startAttr}>${items}</ol>`;
      }
      return `<ul>${items}</ul>`;
    }
    case "html": {
      const trimmed = token.raw.trim();
      return trimmed ? `<p>${escapeHtml(trimmed)}</p>` : "";
    }
    case "text": {
      const text = token as Tokens.Text;
      const body = renderPrerenderInlineTokens(text.tokens, text.text);
      return body ? `<p>${body}</p>` : "";
    }
    default:
      return "";
  }
}

function renderPrerenderBlockTokens(tokens: readonly Token[], depth: number): string {
  const html: string[] = [];
  for (const token of tokens) {
    const rendered = renderPrerenderBlockToken(token, depth);
    if (rendered) html.push(rendered);
  }
  return html.join("\n");
}

/** Server-side XSS-safe Markdown pre-renderer (uses production `marked` Lexer so client share bundles omit `marked`). */
export function prerenderShareMarkdown(source: string): string {
  const clean = String(source ?? "").replace(/\u0000/g, "");
  if (!clean.trim()) return "";
  const tokens = Lexer.lex(clean, { gfm: true, breaks: true });
  return renderPrerenderBlockTokens(tokens, 0);
}

export type ShareHtmlLang = "zh-CN" | "en";

export interface DesignShareRenderOptions {
  lang?: ShareHtmlLang;
  /** Optional taskId -> title map for single-design shares where `snapshot.notes` is empty. */
  taskTitles?: ReadonlyMap<string, string> | Record<string, string>;
}

export const REPORT_KIND_LABELS: Record<ShareHtmlLang, Record<string, string>> = {
  "zh-CN": { research: "调研", review: "评审", verify: "验证", note: "备注" }, // i18n-ignore
  en: { research: "Research", review: "Review", verify: "Verify", note: "Note" },
};

export const DESIGN_SHARE_FRAME_MARKER = "/*design-share-frame/1*/";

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
  "function isIgnoredTag(t){return t==='SCRIPT'||t==='STYLE'||t==='LINK'||t==='META'||t==='NOSCRIPT'||t==='TEMPLATE';}",
  "function visChildren(node){var out=[];if(!node||!node.children)return out;for(var i=0;i<node.children.length;i+=1){var c=node.children[i];if(!c||isIgnoredTag(c.tagName))continue;if(c.getAttribute('data-share-hidden-nav')==='1')continue;try{if(getComputedStyle(c).display==='none')continue;}catch(e){}out.push(c);}return out;}",
  "function isShellContainer(el){if(!el||el.nodeType!==1)return false;var t=el.tagName;if(t==='NAV'||t==='HEADER')return false;if(t==='MAIN')return true;if(t!=='DIV'&&t!=='SECTION'&&t!=='ARTICLE')return false;var cls=typeof el.className==='string'?el.className:'';if(/\\b(?:page|shell|app|wrap|wrapper|container|layout|stage|canvas|frame|viewport|root|screen)\\b/i.test(cls))return true;return visChildren(el).length>=2;}",
  "function collectTopCandidates(){var list=[],cur=document.body;if(!cur)return list;for(var depth=0;depth<3&&cur;depth+=1){var ch=visChildren(cur);if(ch.length===1&&isShellContainer(ch[0])){cur=ch[0];continue;}break;}var finalCh=visChildren(cur);for(var k=0;k<Math.min(2,finalCh.length);k+=1)list.push(finalCh[k]);return list;}",
  "function isStructural(el){var t=el&&el.tagName;return t==='MAIN'||t==='SECTION'||t==='ARTICLE';}",
  "function hasExplicitRibbon(el){var cls=typeof el.className==='string'?el.className:'';var aria=el.getAttribute('aria-label')||'';var dcId=el.getAttribute('data-dc-id')||'';return /\\b(?:proto-ribbon|canvas-nav|artboard-nav|deck-nav|prototype-nav|screen-nav|board-nav|page-tabs|proto-nav)\\b/i.test(cls)||/画布导航|原型导航|页面切换|画板导航|artboard\\s*nav|prototype\\s*nav/i.test(aria)||/^(?:ribbon|proto-ribbon|canvas-nav|artboard-nav)$/i.test(dcId);}", // i18n-ignore
  "function isNearTopBar(el){if(!el||el.nodeType!==1)return false;if(hasExplicitRibbon(el))return true;if(isStructural(el))return false;var r;try{r=el.getBoundingClientRect();}catch(e){return false;}if(!r||(r.width===0&&r.height===0))return false;var tag=el.tagName,role=(el.getAttribute('role')||'').toLowerCase();if(tag==='NAV'||tag==='HEADER'||role==='navigation'||role==='tablist'||role==='banner')return r.top<160&&r.height>0&&r.height<=160;return r.top<140&&r.height>0&&r.height<=120;}",
  "function isSequentialNumberTabs(items){if(!items||items.length<3)return false;var nums=[];for(var i=0;i<items.length;i+=1){var tx=(items[i].textContent||'').trim();var m=/^(?:0([1-9])|([1-9]\\d?))(?=$|[\\s·.\\-—:\\uff1a\\/\\|]|[^\\dA-Za-z])/.exec(tx);if(!m)continue;var n=parseInt(m[1]||m[2],10);if(n>=1&&n<=24&&nums.indexOf(n)===-1)nums.push(n);}if(nums.length<3||nums.length/items.length<0.5)return false;var asc=0,minN=nums[0],maxN=nums[0];for(var j=0;j<nums.length;j+=1){if(nums[j]<minN)minN=nums[j];if(nums[j]>maxN)maxN=nums[j];if(j>0&&nums[j]>nums[j-1]&&nums[j]-nums[j-1]<=2)asc+=1;}return asc>=2&&minN<=2&&(maxN-minN)<=nums.length+2;}", // i18n-ignore
  "function isProtoRibbon(el){",
  "if(!el||el.nodeType!==1)return false;",
  "var tag=el.tagName;if(isIgnoredTag(tag))return false;",
  "if(el.querySelector('h1,input,select,textarea'))return false;",
  "var explicit=hasExplicitRibbon(el);",
  "if(!explicit&&isStructural(el))return false;",
  "if(!explicit&&!isNearTopBar(el))return false;",
  "var items=el.querySelectorAll('a,button,[role=\"tab\"],[data-dc-link]');if(items.length<2)return false;",
  "if(explicit)return true;",
  "var hit=0;for(var i=0;i<items.length;i+=1){",
  "var a=items[i],href=(a.getAttribute('href')||'').trim();",
  "if(a.hasAttribute('data-dc-link')||(href&&!/^(?:[a-z][a-z0-9+.-]*:|\\/\\/|#)/i.test(href)&&/\\.html?(?:[?#].*)?$/i.test(href)))hit+=1;",
  "}",
  "if(hit>=2&&hit/items.length>=0.6)return true;",
  "return isSequentialNumberTabs(items);",
  "}",
  "function hasVisibleIcon(el){if(el.querySelector('img,canvas,picture'))return true;var svgs=el.querySelectorAll('svg');for(var i=0;i<svgs.length;i+=1){var shapes=svgs[i].querySelectorAll('path,circle,rect,line,polyline,polygon,ellipse,use');for(var j=0;j<shapes.length;j+=1){try{if(getComputedStyle(shapes[j]).display!=='none')return true;}catch(e){return true;}}}var cls=typeof el.className==='string'?el.className:'';if(/\\b(?:fa|fas|far|fab|bi|ri|ti|lucide|icon|material-icons|iconfont)\\b/i.test(cls))return true;var kids=el.querySelectorAll('*');for(var k=0;k<kids.length;k+=1){var kc=typeof kids[k].className==='string'?kids[k].className:'';if(/\\b(?:fa|fas|far|fab|bi|ri|ti|lucide|icon|material-icons|iconfont)\\b/i.test(kc))return true;try{var bg=getComputedStyle(kids[k]).backgroundImage;if(bg&&bg!=='none')return true;}catch(e){}}try{var sbg=getComputedStyle(el).backgroundImage;if(sbg&&sbg!=='none'&&!/gradient/i.test(sbg))return true;}catch(e){}return false;}",
  "function isReplayText(s){var raw=(s||'').trim().replace(/^[\\s↻↺▶▸►⟲⟳·•\\-]+/,'');return /^(?:重播动效|重播动画|重新播放动效|重新播放动画|replay\\s*motion|replay\\s*animation|replay\\s*all)$/i.test(raw);}", // i18n-ignore
  "function isMetaControl(ce){var tx=((ce.textContent||'')||'').trim(),al=(ce.getAttribute('aria-label')||'').trim(),ti=(ce.getAttribute('title')||'').trim();var check=tx||al||ti;if(!check)return true;return /^(?:深色|浅色|主题|暗黑|亮色|打印|导出|分享|全屏|帮助|说明|返回|首页|v\\d+(?:\\.\\d+)*|dark|light|theme|print|export|share|fullscreen|help|back|home)$/i.test(check);}", // i18n-ignore
  "function cleanTopBarNoise(bar){if(!bar||bar.nodeType!==1)return false;var changed=false;var btns=bar.querySelectorAll('button,[role=\"button\"],a.btn,a[class*=\"btn\"]');for(var i=0;i<btns.length;i+=1){var b=btns[i];if(b.hasAttribute('data-dc-keep')||b.getAttribute('data-share-hidden-empty-btn')==='1')continue;var tx=(b.textContent||'').replace(/[\\s\\u200b\\u00a0]+/g,'');var al=(b.getAttribute('aria-label')||'').trim();var ti=(b.getAttribute('title')||'').trim();if(!tx&&!al&&!ti&&!hasVisibleIcon(b)){b.setAttribute('data-share-hidden-empty-btn','1');b.style.setProperty('display','none','important');changed=true;}}var hasLabControls=Boolean(bar.querySelector('input[type=\"range\"]'));if(!hasLabControls){var speedHits=0;var allCtrl=bar.querySelectorAll('button,[role=\"button\"],a');for(var s=0;s<allCtrl.length;s+=1){var stx=(allCtrl[s].textContent||'').trim();if(/^(?:0?\\.\\d+|1|2)[x×]$/i.test(stx))speedHits+=1;}if(speedHits>=2)hasLabControls=true;}if(!hasLabControls){var acts=bar.querySelectorAll('button,[role=\"button\"],a');for(var j=0;j<acts.length;j+=1){var act=acts[j];if(act.hasAttribute('data-dc-keep')||act.getAttribute('data-share-hidden-replay')==='1')continue;if(isReplayText(act.textContent)||isReplayText(act.getAttribute('aria-label'))||isReplayText(act.getAttribute('title'))){act.setAttribute('data-share-hidden-replay','1');act.style.setProperty('display','none','important');changed=true;}}}return changed;}",
  "function hideElNav(el){if(!el||(!hasExplicitRibbon(el)&&isStructural(el)))return;el.setAttribute('data-share-hidden-nav','1');el.style.setProperty('display','none','important');}",
  "function hideProtoRibbon(){",
  "if(isDemo)return;",
  "var archetype=typeof window.__DC_SHARE_ARCHETYPE__==='string'?window.__DC_SHARE_ARCHETYPE__:'';",
  "var cands=collectTopCandidates();",
  "if(archetype==='ui'){",
  "for(var u=0;u<cands.length;u+=1){",
  "var uc=cands[u];if(!uc||uc.getAttribute('data-share-hidden-nav')==='1')continue;",
  "if(hasExplicitRibbon(uc)){hideElNav(uc);continue;}",
  "var usubs=uc.querySelectorAll('nav,[role=\"navigation\"],[role=\"tablist\"],ul,div');",
  "for(var uj=0;uj<usubs.length;uj+=1){var us=usubs[uj];if(us.getAttribute('data-share-hidden-nav')==='1')continue;if(hasExplicitRibbon(us))hideElNav(us);}",
  "}",
  "return;",
  "}",
  "for(var i=0;i<cands.length;i+=1){",
  "var el=cands[i];if(!el||el.getAttribute('data-share-hidden-nav')==='1')continue;",
  "if(isProtoRibbon(el)){hideElNav(el);continue;}",
  "var isBar=isNearTopBar(el);",
  "if(!isBar)continue;",
  "var hidSub=false;",
  "var subs=el.querySelectorAll('nav,[role=\"navigation\"],[role=\"tablist\"],ul,div');",
  "for(var j=0;j<subs.length;j+=1){var sub=subs[j];if(sub.getAttribute('data-share-hidden-nav')==='1')continue;if(isProtoRibbon(sub)){hideElNav(sub);hidSub=true;}}",
  "var cleanedNoise=cleanTopBarNoise(el);",
  "var hadHiddenSub=hidSub||Boolean(el.querySelector('[data-share-hidden-nav=\"1\"]'));",
  "if((hadHiddenSub||cleanedNoise)&&!isStructural(el)&&!el.querySelector('input,select,textarea,form,table,canvas')){",
  "var remCtrl=0,ctrls=el.querySelectorAll('a,button,[role=\"tab\"],[role=\"button\"]');",
  "for(var c=0;c<ctrls.length;c+=1){var ce=ctrls[c];if(ce.closest('[data-share-hidden-nav=\"1\"],[data-share-hidden-empty-btn=\"1\"],[data-share-hidden-replay=\"1\"]'))continue;try{if(getComputedStyle(ce).display==='none')continue;}catch(e){}if(isMetaControl(ce))continue;remCtrl+=1;}",
  "var remText='';var clone=el.cloneNode(true);var hiddenNodes=clone.querySelectorAll('[data-share-hidden-nav=\"1\"],[data-share-hidden-empty-btn=\"1\"],[data-share-hidden-replay=\"1\"]');for(var h=0;h<hiddenNodes.length;h+=1)hiddenNodes[h].remove();remText=(clone.textContent||'').replace(/\\s+/g,' ').trim();",
  "var barH=0;try{barH=el.getBoundingClientRect().height;}catch(e){barH=0;}",
  "if(hadHiddenSub&&remCtrl===0&&barH>0&&barH<=140&&remText.length<=140){hideElNav(el);}",
  "}",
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

// Labels inside the offline share page support both zh-CN (default) and en, including live in-page toggle.
export const LABELS_ZH = {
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
  baselinePrefix: "正式版 ", // i18n-ignore
  pairsTitle: "画板对照", // i18n-ignore
  checklistTitle: "检查清单", // i18n-ignore
  deliveryRecord: "交付记录", // i18n-ignore
  deliveryCommit: "提交", // i18n-ignore
  deliveryBranch: "分支", // i18n-ignore
  deliveryTask: "任务", // i18n-ignore
  deliveryTime: "交付时间", // i18n-ignore
  decisionEvidence: "决策证据", // i18n-ignore
  evidenceCommit: "提交", // i18n-ignore
  evidenceTask: "任务", // i18n-ignore
  evidenceFiles: "个变更文件", // i18n-ignore
  evidenceReport: "关联报告", // i18n-ignore
  actorUser: "人工确认", // i18n-ignore
  actorReconciler: "自动校验", // i18n-ignore
  actorAgent: "执行记录", // i18n-ignore
  lightboxOpen: "放大精读 (Z)", // i18n-ignore
  lightboxClose: "关闭灯箱 (Esc)", // i18n-ignore
  lightboxZoomIn: "放大 (+)", // i18n-ignore
  lightboxZoomOut: "缩小 (-)", // i18n-ignore
  lightboxReset: "复位缩放 (0)", // i18n-ignore
  lightboxInteractMode: "交互", // i18n-ignore
  lightboxPanMode: "平移", // i18n-ignore
  cardZoomFit: "适宽", // i18n-ignore
  cardZoomActualTip: "1:1 展开精读（可横向拖动）", // i18n-ignore
  cardZoomFitTip: "恢复适宽显示", // i18n-ignore
  paletteOpen: "快速跳转 (⌘K)", // i18n-ignore
  palettePlaceholder: "搜索画板、报告或视图模式…", // i18n-ignore
  paletteEmpty: "没有匹配的条目", // i18n-ignore
  paletteGroupBoards: "画板", // i18n-ignore
  paletteGroupModes: "视图模式", // i18n-ignore
  paletteGroupActions: "快捷操作", // i18n-ignore
  navFilterPlaceholder: "过滤画板或报告…", // i18n-ignore
  shortcutsTitle: "快捷键速查", // i18n-ignore
  shortcutsGroupViews: "视图切换", // i18n-ignore
  shortcutsGroupBrowse: "浏览与缩放", // i18n-ignore
  shortcutsGroupTools: "辅助工具", // i18n-ignore
  shortcutsEsc: "关闭浮层 / 退出当前模式", // i18n-ignore
  commentsAll: "全部", // i18n-ignore
  noMatchingComments: "当前筛选下暂无批注", // i18n-ignore
  liveReviewBadge: "实时同步", // i18n-ignore
  liveReviewConnecting: "连接中…", // i18n-ignore
  liveReviewOffline: "离线只读", // i18n-ignore
  liveReviewArtboardLabel: "关联画板", // i18n-ignore
  liveReviewAuthorPlaceholder: "署名（可选）", // i18n-ignore
  liveReviewBodyPlaceholder: "写下评审批注，实时回流桌面画布…", // i18n-ignore
  liveReviewSubmit: "发送批注", // i18n-ignore
  liveReviewSending: "发送中…", // i18n-ignore
  liveReviewSent: "已实时同步回桌面画布", // i18n-ignore
  liveReviewFailed: "发送失败，请重试", // i18n-ignore
  moreControls: "更多控制", // i18n-ignore
  langSwitch: "EN",
  langSwitchTitle: "Switch to English",
};

export type ShareLabels = typeof LABELS_ZH;

export const LABELS_EN: ShareLabels = {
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
  deliveryRecord: "Delivery Record",
  deliveryCommit: "Commit",
  deliveryBranch: "Branch",
  deliveryTask: "Task",
  deliveryTime: "Delivered",
  decisionEvidence: "Evidence",
  evidenceCommit: "Commit",
  evidenceTask: "Task",
  evidenceFiles: "files changed",
  evidenceReport: "Report",
  actorUser: "User",
  actorReconciler: "Auto-reconciled",
  actorAgent: "Agent",
  lightboxOpen: "Inspect zoom (Z)",
  lightboxClose: "Close lightbox (Esc)",
  lightboxZoomIn: "Zoom in (+)",
  lightboxZoomOut: "Zoom out (-)",
  lightboxReset: "Reset zoom (0)",
  lightboxInteractMode: "Interact",
  lightboxPanMode: "Pan",
  cardZoomFit: "Fit",
  cardZoomActualTip: "Expand 1:1 to pan horizontally",
  cardZoomFitTip: "Fit to width",
  paletteOpen: "Quick jump (⌘K)",
  palettePlaceholder: "Search artboards, reports, or modes…",
  paletteEmpty: "No matching items",
  paletteGroupBoards: "Artboards",
  paletteGroupModes: "View modes",
  paletteGroupActions: "Actions",
  navFilterPlaceholder: "Filter boards or reports…",
  shortcutsTitle: "Keyboard shortcuts",
  shortcutsGroupViews: "Views",
  shortcutsGroupBrowse: "Navigation & Zoom",
  shortcutsGroupTools: "Tools",
  shortcutsEsc: "Close overlay / exit mode",
  commentsAll: "All",
  noMatchingComments: "No comments match this filter",
  liveReviewBadge: "Live sync",
  liveReviewConnecting: "Connecting…",
  liveReviewOffline: "Offline",
  liveReviewArtboardLabel: "Artboard",
  liveReviewAuthorPlaceholder: "Your name (optional)",
  liveReviewBodyPlaceholder: "Write a review note — syncs live to Desktop Canvas…",
  liveReviewSubmit: "Send note",
  liveReviewSending: "Sending…",
  liveReviewSent: "Synced to Desktop Canvas",
  liveReviewFailed: "Failed to send, please retry",
  moreControls: "More controls",
  langSwitch: "中文", // i18n-ignore
  langSwitchTitle: "切换到中文", // i18n-ignore
};

export interface StageGroup {
  stage: ReportStage;
  artboards: ReportArtboard[];
}

export function isImageDataUri(value: string | undefined): boolean {
  return typeof value === "string" && /^data:image\/(?:png|jpe?g|webp|gif|avif|bmp|svg\+xml);/i.test(value.trim());
}

export function isImageArtboard(artboard: ReportArtboard, src?: string): boolean {
  if (artboard.kind === "image") return true;
  if (isImageDataUri(artboard.relPath) || isImageDataUri(artboard.file) || (src && isImageDataUri(src))) return true;
  const target = (artboard.file || artboard.relPath || "").split(/[?#]/)[0] ?? "";
  return /\.(?:png|jpe?g|webp|gif|avif|bmp|svg)$/i.test(target);
}

export function isSafeRelativePath(value: string): boolean {
  if (!value || value.startsWith("/") || value.includes("\\") || value.includes("\0")) return false;
  return value.split("/").every(segment => segment.length > 0 && segment !== "." && segment !== "..");
}

export function isSafeArtboard(artboard: ReportArtboard, design: ReportDesign): boolean {
  if (isImageDataUri(artboard.relPath) || isImageDataUri(artboard.file)) return true;
  if (design.exportPath && !isSafeRelativePath(design.exportPath)) return false;
  const rel = artboard.relPath ?? (design.exportPath ? `${design.exportPath}/${artboard.file}` : "");
  return isSafeRelativePath(rel);
}

export function normalizeGroups(design: ReportDesign, L: ShareLabels): StageGroup[] {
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

export function displayReportTitle(report: { id: string; title?: string | null }): string {
  return sanitizeDisplayTitle(report.title, { allowPlaceholder: true })
    ?? (isRawInternalId(report.id) ? shortEntityTag(report.id) : report.id);
}

export function encodeRelPath(relPath: string): string {
  return relPath.split("/").map(segment => encodeURIComponent(segment)).join("/");
}

export function artboardSrc(artboard: ReportArtboard, design: ReportDesign): string {
  if (isImageDataUri(artboard.relPath)) return artboard.relPath!.trim();
  if (isImageDataUri(artboard.file)) return artboard.file.trim();
  const rel = artboard.relPath ?? `${design.exportPath ?? ""}/${artboard.file}`;
  return `./${encodeRelPath(rel)}`;
}

export interface ShareVersionMeta {
  versionLabel: string | null;
  branch: string | null;
  isPrimary: boolean;
  /** True when the status badge already includes this exact version label on desktop. */
  duplicatedInStatus: boolean;
}

export function statusOf(design: ReportDesign, L: ShareLabels): { label: string; tone: "success" | "warning" | "info" | "neutral" } {
  const version = design.workflow?.activeBaseline ?? design.workflow?.workingVersion ?? "";
  const { label, tone } = deriveShareStatus(design.workflow?.state, version, L);
  return { label, tone };
}

export function versionMetaOf(design: ReportDesign): ShareVersionMeta {
  const wf = design.workflow;
  const versionLabel =
    wf?.currentVersionLabel?.trim()
    || wf?.activeBaseline?.trim()
    || wf?.workingVersion?.trim()
    || null;
  const rawBranch = wf?.currentBranch?.trim() ?? "";
  const branch = rawBranch && rawBranch.toLowerCase() !== "main" ? rawBranch : null;
  const isPrimary = wf?.isPrimaryVersion === true;
  const statusVersion = (wf?.activeBaseline ?? wf?.workingVersion ?? "").trim();
  const statusShowsVersion = wf?.state === "approved";
  const duplicatedInStatus = Boolean(statusShowsVersion && versionLabel && statusVersion && versionLabel === statusVersion);
  return { versionLabel, branch, isPrimary, duplicatedInStatus };
}

export function stripLeadingNumber(text: string): string {
  const stripped = text.replace(/^\d{1,2}[\s.、·:-]+/, "").trim();
  return stripped || text;
}

export function isNearDuplicateSubtitle(stageTitle: string, boardTitle: string): boolean {
  const a = stageTitle.replace(/^\d{2}[\s.、·:-]+/, "").trim();
  const b = boardTitle.replace(/^\d{2}[\s.、·:-]+/, "").trim();
  if (!a || !b) return true;
  if (a === b || a.includes(b) || b.includes(a)) return true;
  const prefix = Math.min(a.length, b.length, 6);
  return prefix >= 4 && a.slice(0, prefix) === b.slice(0, prefix);
}

export function formatShareDate(value: string | undefined | null, lang: ShareHtmlLang = "zh-CN"): string {
  if (!value) return "";
  const ts = Date.parse(value);
  if (!Number.isFinite(ts)) return value;
  if (lang === "en") {
    return `${new Date(ts).toISOString().replace("T", " ").slice(0, 16)} UTC`;
  }
  const local = new Date(ts + 8 * 60 * 60 * 1000);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${local.getUTCFullYear()}-${pad(local.getUTCMonth() + 1)}-${pad(local.getUTCDate())} ${pad(local.getUTCHours())}:${pad(local.getUTCMinutes())} (+08:00)`;
}

export function actorLabelKey(actor: string | undefined): "actorUser" | "actorReconciler" | "actorAgent" | null {
  if (actor === "user") return "actorUser";
  if (actor === "reconciler") return "actorReconciler";
  if (actor === "agent") return "actorAgent";
  return null;
}

export function formatTaskRefDisplay(
  taskId: string,
  explicitTitle: unknown,
  noteTitles: ReadonlyMap<string, string>,
): { text: string; mono: boolean } {
  const fromField = typeof explicitTitle === "string"
    ? sanitizeDisplayTitle(explicitTitle, { allowPlaceholder: true })
    : null;
  if (fromField) return { text: fromField, mono: false };
  const fromNotes = sanitizeDisplayTitle(noteTitles.get(taskId), { allowPlaceholder: true });
  if (fromNotes) return { text: fromNotes, mono: false };
  if (isRawInternalId(taskId)) return { text: shortEntityTag(taskId), mono: true };
  return { text: taskId, mono: true };
}

export function buildSharePayload(snapshot: ExportSnapshot, design: ReportDesign, options?: DesignShareRenderOptions) {
  const lang: ShareHtmlLang = options?.lang === "en" ? "en" : "zh-CN";
  const L = lang === "en" ? LABELS_EN : LABELS_ZH;
  const reportKindLabels = REPORT_KIND_LABELS[lang];
  const groups = normalizeGroups(design, L);
  const allBoards = groups.flatMap(group => group.artboards);
  const noteTitles = new Map(snapshot.notes.map(note => [note.id, note.title]));
  if (options?.taskTitles) {
    const entries = typeof (options.taskTitles as ReadonlyMap<string, string>).entries === "function"
      ? [...(options.taskTitles as ReadonlyMap<string, string>).entries()]
      : Object.entries(options.taskTitles as Record<string, string>);
    for (const [id, titleText] of entries) {
      if (id && typeof titleText === "string" && titleText.trim() && !noteTitles.has(id)) {
        noteTitles.set(id, titleText.trim());
      }
    }
  }
  const status = statusOf(design, L);
  const versionMeta = versionMetaOf(design);
  const title = design.title || snapshot.title;
  const commentsList = design.comments ?? [];
  const commentsCount = commentsList.length;
  const resolvedCommentsCount = commentsList.filter(item => item.status === "resolved").length;
  const pendingCommentsCount = commentsCount - resolvedCommentsCount;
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
    ...(versionMeta.versionLabel ? { currentVersionLabel: versionMeta.versionLabel } : {}),
    ...(versionMeta.branch ? { currentBranch: versionMeta.branch } : {}),
    ...(design.workflow?.isPrimaryVersion !== undefined ? { isPrimaryVersion: versionMeta.isPrimary } : {}),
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
      title: displayReportTitle(report),
      kind: report.kind,
      format: report.format,
      content: report.content,
      ...(report.format === "markdown" ? { contentHtml: prerenderShareMarkdown(report.content) } : {}),
    })),
  };

  return {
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
  };
}
