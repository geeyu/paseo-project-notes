import { readFile, realpath } from "node:fs/promises";
import path from "node:path";
import mime from "mime";
import { parse as parseHtml, type DefaultTreeAdapterTypes } from "parse5";
import { isInside } from "./config";

const UTF8_MIME = /^(text\/|application\/(javascript|json|xml)$|image\/svg\+xml$)/;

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
  headers.set("Cache-Control", "no-store");
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Referrer-Policy", "no-referrer");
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
export const HTML_FRAME_CSP = [...HTML_CSP_BASE, "frame-ancestors 'self'"].join("; ");
/** Design artboard HTML served under /s/<shareId>/designs/** runs in an opaque sandbox with scripts only. */
export const HTML_DESIGN_ARTBOARD_CSP = [...HTML_CSP_BASE, "sandbox allow-scripts", "frame-ancestors 'self'"].join("; ");

export function textResponse(status: number, text: string, method = "GET", extra?: Record<string, string>): Response {
  const headers = baseSecurityHeaders({ "Content-Type": "text/plain; charset=utf-8", ...extra });
  return new Response(method === "HEAD" ? null : text, { status, headers });
}

const EMBED_HEAD_SCRIPT = `<script>(function(){try{if(window.self!==window.top)document.documentElement.classList.add('kw-embed');}catch(e){document.documentElement.classList.add('kw-embed');}})();</script>`;
const IOS26_LIQUID_GLASS_OVERRIDE = `<style id="kw-ios26-glass">:root{--t-bg-canvas:#f2f2f7;--t-r-lg:20px;}body{background:#f2f2f7!important;}.deck-hero,.deck-card,.overview-card{border-radius:20px!important;border:0.5px solid rgba(15,23,42,0.05)!important;box-shadow:0 1px 2px rgba(15,23,42,0.035),0 6px 20px -4px rgba(15,23,42,0.055)!important;}.mode-seg,.segmented{border-radius:9999px!important;padding:3px!important;background:rgba(118,118,128,0.11)!important;border:0!important;}.mode-seg button,.seg-btn{border-radius:9999px!important;}@media(max-width:899px){.mobile-bar{left:16px!important;right:16px!important;bottom:max(10px,calc(env(safe-area-inset-bottom,0px) - 6px))!important;padding:5px 8px!important;border-radius:9999px!important;background:linear-gradient(180deg,rgba(255,255,255,0.84) 0%,rgba(255,255,255,0.70) 100%)!important;-webkit-backdrop-filter:saturate(200%) blur(24px)!important;backdrop-filter:saturate(200%) blur(24px)!important;border:1px solid rgba(255,255,255,0.88)!important;box-shadow:0 10px 30px rgba(15,23,42,0.12),0 2px 8px rgba(15,23,42,0.05),inset 0 1px 0.5px rgba(255,255,255,0.95)!important;}}</style>`;

/**
 * Ensures pre-exported static share pages also collapse standalone chrome before first paint,
 * adopt iOS 26 Liquid Glass styling, and use `location.replace` for hub back-navigation.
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
  if (headCloseAfter !== -1 && !out.includes('id="kw-ios26-glass"')) {
    out = `${out.slice(0, headCloseAfter)}${IOS26_LIQUID_GLASS_OVERRIDE}\n${out.slice(headCloseAfter)}`;
  }
  out = out.replace(/location\.href\s*=\s*(["'])\.\.\/\.\.\/\1\s*;/g, 'location.replace("../../");');
  return out;
}

/**
 * Traverses the HTML5 AST via `parse5` (ignoring comments/scripts) and inlines local sibling
 * `<link rel="stylesheet">` files confined strictly inside `rootReal`.
 */
export async function inlineLocalStylesheets(html: string, htmlFile: string, rootReal: string): Promise<string> {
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
  for (const link of linkNodes) {
    const cleanHref = link.href.split(/[?#]/)[0] ?? "";
    if (!cleanHref) continue;
    const cssCandidate = path.resolve(path.dirname(htmlFile), cleanHref);
    if (!isInside(rootReal, cssCandidate)) continue;
    const cssReal = await realpath(cssCandidate).catch(() => null);
    if (!cssReal || !isInside(rootReal, cssReal)) continue;
    const css = await readFile(cssReal, "utf8").catch(() => null);
    if (css === null) continue;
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
