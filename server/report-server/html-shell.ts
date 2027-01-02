import { readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import mime from "mime";
import { parse as parseHtml, type DefaultTreeAdapterTypes } from "parse5";
import { isInside } from "./config";

const UTF8_MIME = /^(text\/|application\/(javascript|json|xml|xhtml\+xml)$|image\/svg\+xml$)/;

/** Strict sandboxed CSP for active non-HTML documents (SVG, XHTML, XML). */
export const ACTIVE_NON_HTML_CSP =
  "default-src 'none'; sandbox; style-src 'unsafe-inline'; img-src data:; connect-src 'none'; frame-ancestors 'self'";

const ACTIVE_NON_HTML_MIMES = new Set([
  "image/svg+xml",
  "application/xhtml+xml",
  "application/xml",
  "text/xml",
]);

export function isActiveNonHtmlMime(contentType: string | null | undefined): boolean {
  if (!contentType) return false;
  const base = contentType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  return ACTIVE_NON_HTML_MIMES.has(base);
}

/** Memory-amplification DoS limits for HTML buffering and local CSS inlining. */
export const MAX_HTML_INLINE_BYTES = 10 * 1024 * 1024;
export const MAX_INLINE_CSS_FILES = 24;
export const MAX_INLINE_CSS_FILE_BYTES = 2 * 1024 * 1024;
export const MAX_INLINE_CSS_TOTAL_BYTES = 6 * 1024 * 1024;

export interface InlineStylesheetLimits {
  maxHtmlBytes?: number;
  maxCssFiles?: number;
  maxCssFileBytes?: number;
  maxCssTotalBytes?: number;
}

export function mimeType(file: string): string {
  const type = mime.getType(file);
  if (!type) return "application/octet-stream";
  return UTF8_MIME.test(type) ? `${type}; charset=utf-8` : type;
}

export function baseSecurityHeaders(extra?: Record<string, string>): Headers {
  const headers = new Headers({
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
  });
  if (extra) {
    for (const [name, value] of Object.entries(extra)) headers.set(name, value);
  }
  return headers;
}

export function applySecurityHeaders(headers: Headers): void {
  const isSse = (headers.get("Content-Type") ?? "").toLowerCase().startsWith("text/event-stream");
  headers.set("Cache-Control", isSse ? "no-cache, no-store, no-transform" : "no-store");
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Referrer-Policy", "no-referrer");
  if (!headers.has("Content-Security-Policy") && isActiveNonHtmlMime(headers.get("Content-Type"))) {
    headers.set("Content-Security-Policy", ACTIVE_NON_HTML_CSP);
  }
}

/** Offline share pages keep inline styles/scripts and local assets, but never load remote resources. */
const HTML_CSP_BASE = [
  "default-src 'none'",
  "img-src 'self' data: blob:",
  "style-src 'self' 'unsafe-inline'",
  "script-src 'self' 'unsafe-inline'",
  "font-src 'self' data:",
  "media-src 'self' data: blob:",
  "connect-src 'none'",
  "frame-src 'self'",
  "base-uri 'self'",
  "form-action 'none'",
  "object-src 'none'",
];
/** Top-level share page cannot be framed by any site; embedded artboard HTML may only be framed same-origin. */
export const HTML_TOP_CSP = [...HTML_CSP_BASE, "frame-ancestors 'none'"].join("; ");
/** Live LAN/Keyway design share page allows same-origin review comment API calls while keeping artboard iframes strictly isolated (`connect-src 'none'`). */
export const HTML_DESIGN_SHARE_LIVE_CSP = [
  ...HTML_CSP_BASE.map(d => (d === "connect-src 'none'" ? "connect-src 'self'" : d)),
  "frame-ancestors 'none'",
].join("; ");
export const HTML_FRAME_CSP = [...HTML_CSP_BASE, "frame-ancestors 'self'"].join("; ");
/** Design artboard HTML served under /s/<shareId>/designs/** runs in an opaque sandbox with scripts only. */
export const HTML_DESIGN_ARTBOARD_CSP = [...HTML_CSP_BASE, "sandbox allow-scripts", "frame-ancestors 'self'"].join("; ");

export function textResponse(status: number, text: string, method = "GET", extra?: Record<string, string>): Response {
  const headers = baseSecurityHeaders({ "Content-Type": "text/plain; charset=utf-8", ...extra });
  return new Response(method === "HEAD" ? null : text, { status, headers });
}

const EMBED_HEAD_SCRIPT = `<script>(function(){try{if(window.self!==window.top)document.documentElement.classList.add('kw-embed');}catch(e){document.documentElement.classList.add('kw-embed');}})();</script>`;
export const IOS26_LIQUID_GLASS_OVERRIDE = `<style id="kw-ios26-glass">:root{--t-r-lg:20px;}html:not([data-theme="dark"]){--t-bg-canvas:#f2f2f7;}html:not([data-theme="dark"]) body{background:#f2f2f7!important;}.deck-hero,.deck-card,.overview-card{border-radius:20px!important;}html:not([data-theme="dark"]) .deck-hero,html:not([data-theme="dark"]) .deck-card,html:not([data-theme="dark"]) .overview-card{border:0.5px solid rgba(15,23,42,0.05)!important;box-shadow:0 1px 2px rgba(15,23,42,0.035),0 6px 20px -4px rgba(15,23,42,0.055)!important;}.mode-seg,.segmented{border-radius:9999px!important;padding:3px!important;border:0!important;}html:not([data-theme="dark"]) .mode-seg,html:not([data-theme="dark"]) .segmented{background:rgba(118,118,128,0.11)!important;}.mode-seg button,.seg-btn{border-radius:9999px!important;}html[data-theme="dark"]{--t-bg-canvas:#0f1117;}html[data-theme="dark"] body{background:#0f1117!important;}html[data-theme="dark"] .deck-hero,html[data-theme="dark"] .deck-card,html[data-theme="dark"] .overview-card{border:0.5px solid rgba(255,255,255,0.09)!important;box-shadow:0 1px 2px rgba(0,0,0,0.32),0 8px 24px -4px rgba(0,0,0,0.48)!important;}html[data-theme="dark"] .mode-seg,html[data-theme="dark"] .segmented{background:rgba(148,163,184,0.14)!important;}@media(max-width:899px){.mobile-bar{-webkit-backdrop-filter:saturate(200%) blur(24px)!important;backdrop-filter:saturate(200%) blur(24px)!important;}html:not([data-theme="dark"]) .mobile-bar{background:linear-gradient(180deg,rgba(255,255,255,0.84) 0%,rgba(255,255,255,0.70) 100%)!important;border:1px solid rgba(255,255,255,0.88)!important;box-shadow:0 10px 30px rgba(15,23,42,0.12),0 2px 8px rgba(15,23,42,0.05),inset 0 1px 0.5px rgba(255,255,255,0.95)!important;}html[data-theme="dark"] .mobile-bar{background:linear-gradient(180deg,rgba(28,33,45,0.86) 0%,rgba(20,24,34,0.78) 100%)!important;border:1px solid rgba(255,255,255,0.14)!important;box-shadow:0 12px 32px rgba(0,0,0,0.46),0 2px 8px rgba(0,0,0,0.26),inset 0 1px 0.5px rgba(255,255,255,0.12)!important;}}</style>`;

function isDesignShareDocument(html: string): boolean {
  return html.includes("window.__SHARE__") || /\bdata-view=/i.test(html);
}

/**
 * Ensures pre-exported static share pages also collapse standalone chrome before first paint,
 * adopt iOS 26 Liquid Glass styling (only on single-design share pages, never generic reports),
 * and use `location.replace` for hub back-navigation.
 */
export function patchEmbedShareIndexHtml(html: string): string {
  let out = html;
  const headEnd = out.search(/<\/head>/i);
  const headSlice = headEnd === -1 ? "" : out.slice(0, headEnd);
  if (
    headEnd !== -1 &&
    !headSlice.includes("classList.add('kw-embed')") &&
    !headSlice.includes('classList.add("kw-embed")')
  ) {
    const headOpen = out.search(/<head\b[^>]*>/i);
    if (headOpen !== -1) {
      const insertAt = out.indexOf(">", headOpen) + 1;
      out = `${out.slice(0, insertAt)}\n${EMBED_HEAD_SCRIPT}${out.slice(insertAt)}`;
    }
  }
  const headCloseAfter = out.search(/<\/head>/i);
  if (headCloseAfter !== -1 && isDesignShareDocument(out) && !out.includes('id="kw-ios26-glass"')) {
    out = `${out.slice(0, headCloseAfter)}${IOS26_LIQUID_GLASS_OVERRIDE}\n${out.slice(headCloseAfter)}`;
  }
  out = out.replace(/location\.href\s*=\s*(["'])\.\.\/\.\.\/\1\s*;/g, 'location.replace("../../");');
  return out;
}

const LIVE_REVIEW_META = `<meta name="pn-live-review" content="1">`;

/** Marks a hub-served design share page as live-review capable so mobile/desktop reviewers can post real-time annotations. */
export function injectLiveReviewMeta(html: string): string {
  const headOpen = html.search(/<head\b[^>]*>/i);
  if (headOpen === -1) return html;
  const headClose = html.search(/<\/head>/i);
  const headSlice = headClose === -1 ? html.slice(headOpen) : html.slice(headOpen, headClose);
  if (headSlice.includes('name="pn-live-review"') || headSlice.includes("name='pn-live-review'")) return html;
  const insertAt = html.indexOf(">", headOpen) + 1;
  return `${html.slice(0, insertAt)}\n${LIVE_REVIEW_META}${html.slice(insertAt)}`;
}

// i18n-ignore: static standalone 403 HTML page served without client i18n runtime
const HUB_INDEX_FORBIDDEN_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>403 · Direct Share Link Required</title>
<style>
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #f5f5f7; color: #1d1d1f; font: 15px/1.6 system-ui, -apple-system, sans-serif; padding: 24px; }
  main { max-width: 460px; background: #ffffff; border: 1px solid rgba(15, 23, 42, 0.08); border-radius: 16px; padding: 24px 28px; box-shadow: 0 4px 16px rgba(15, 23, 42, 0.05); }
  h1 { margin: 0 0 8px; font-size: 18px; }
  p { margin: 0; color: #515154; }
  code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; background: #f2f2f7; padding: 2px 6px; border-radius: 6px; }
</style>
</head>
<body>
  <main>
    <h1>需要完整分享链接</h1>
    <p>分享目录索引仅限本机访问，请通过完整的分享链接 <code>/s/&lt;shareId&gt;/</code> 访问目标页面。</p>
  </main>
</body>
</html>
`;

export function renderHubIndexForbiddenHtml(): string {
  return HUB_INDEX_FORBIDDEN_HTML;
}

/**
 * Traverses the HTML5 AST via `parse5` (ignoring comments/scripts) and inlines local sibling
 * `<link rel="stylesheet">` files confined strictly inside `rootReal`, bounded by file count and size caps.
 */
export async function inlineLocalStylesheets(
  html: string,
  htmlFile: string,
  rootReal: string,
  limits: InlineStylesheetLimits = {},
): Promise<string> {
  const maxHtmlBytes = limits.maxHtmlBytes ?? MAX_HTML_INLINE_BYTES;
  const maxCssFiles = limits.maxCssFiles ?? MAX_INLINE_CSS_FILES;
  const maxCssFileBytes = limits.maxCssFileBytes ?? MAX_INLINE_CSS_FILE_BYTES;
  const maxCssTotalBytes = limits.maxCssTotalBytes ?? MAX_INLINE_CSS_TOTAL_BYTES;

  if (Buffer.byteLength(html, "utf8") > maxHtmlBytes) return html;

  const doc = parseHtml(html, { sourceCodeLocationInfo: true });
  const linkNodes: Array<{ start: number; end: number; href: string }> = [];
  const stack: DefaultTreeAdapterTypes.Node[] = [doc];

  while (stack.length > 0) {
    const node = stack.pop()!;
    if ("tagName" in node && node.tagName.toLowerCase() === "link" && "attrs" in node) {
      let isStylesheet = false;
      let rawHref = "";
      for (const attr of node.attrs) {
        const name = attr.name.toLowerCase();
        if (name === "rel") {
          isStylesheet = attr.value.toLowerCase().split(/\s+/).includes("stylesheet");
        } else if (name === "href") {
          rawHref = attr.value.trim();
        }
      }
      const loc = node.sourceCodeLocation;
      if (
        isStylesheet &&
        rawHref &&
        !/^(?:https?:|\/\/|data:|\/)/i.test(rawHref) &&
        loc &&
        typeof loc.startOffset === "number" &&
        typeof loc.endOffset === "number"
      ) {
        linkNodes.push({ start: loc.startOffset, end: loc.endOffset, href: rawHref });
      }
    }
    if ("childNodes" in node && Array.isArray(node.childNodes)) {
      for (let i = node.childNodes.length - 1; i >= 0; i -= 1) {
        stack.push(node.childNodes[i]!);
      }
    }
  }

  if (linkNodes.length === 0) return html;
  linkNodes.sort((a, b) => a.start - b.start);

  const replacements: Array<{ start: number; end: number; css: string }> = [];
  let inlinedCount = 0;
  let inlinedTotalBytes = 0;
  for (const link of linkNodes) {
    if (inlinedCount >= maxCssFiles) break;
    const cleanHref = link.href.split(/[?#]/)[0] ?? "";
    if (!cleanHref) continue;
    const cssCandidate = path.resolve(path.dirname(htmlFile), cleanHref);
    if (!isInside(rootReal, cssCandidate)) continue;
    const cssReal = await realpath(cssCandidate).catch(() => null);
    if (!cssReal || !isInside(rootReal, cssReal)) continue;
    const cssInfo = await stat(cssReal).catch(() => null);
    if (!cssInfo?.isFile()) continue;
    if (cssInfo.size > maxCssFileBytes || inlinedTotalBytes + cssInfo.size > maxCssTotalBytes) continue;
    const css = await readFile(cssReal, "utf8").catch(() => null);
    if (css === null) continue;
    const cssBytes = Buffer.byteLength(css, "utf8");
    if (cssBytes > maxCssFileBytes || inlinedTotalBytes + cssBytes > maxCssTotalBytes) continue;
    inlinedCount += 1;
    inlinedTotalBytes += cssBytes;
    replacements.push({ start: link.start, end: link.end, css });
  }

  if (replacements.length === 0) return html;
  let out = "";
  let cursor = 0;
  for (const rep of replacements) {
    if (rep.start < cursor) continue;
    out += html.slice(cursor, rep.start);
    out += `<style>${rep.css.replace(/<\/style/gi, "<\\/style")}</style>`;
    cursor = rep.end;
  }
  out += html.slice(cursor);
  return out;
}

export function extractRedirectLangQuery(rawUrl: string): string {
  const qIdx = rawUrl.indexOf("?");
  if (qIdx === -1) return "";
  const params = new URLSearchParams(rawUrl.slice(qIdx + 1));
  const langParam = params.get("lang")?.trim().toLowerCase();
  if (!langParam) return "";
  if (langParam === "en" || langParam.startsWith("en-")) return "?lang=en";
  if (langParam === "zh" || langParam.startsWith("zh-")) return "?lang=zh-CN";
  return "";
}
