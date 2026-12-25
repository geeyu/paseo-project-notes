/**
 * Blocks loading from the network: designs may use inline and data: resources only. It does not stop
 * a page from navigating itself, and markup before <head> runs before it; the overviews say so.
 */
export const DESIGN_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline' 'unsafe-eval'",
  "style-src 'unsafe-inline' data:",
  "img-src data: blob:",
  "font-src data:",
  "media-src data: blob:",
  "connect-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
].join("; ");

export function escapeScript(code: string): string {
  return code.replace(/<\/script/gi, "<\\/script");
}

const TAG_ATTRS = `(?:[^>"']|"[^"]*"|'[^']*')*`;
const DOCTYPE_RE = new RegExp(`^<!doctype\\b${TAG_ATTRS}>`, "i");
const HTML_OPEN_RE = new RegExp(`^<html\\b${TAG_ATTRS}>`, "i");
const HEAD_OPEN_RE = new RegExp(`^<head\\b${TAG_ATTRS}>`, "i");

/** Advances past leading whitespace and HTML comments (`<!-- ... -->`). */
function skipTrivia(html: string, from: number): { pos: number; unclosedComment: boolean } {
  let pos = from;
  while (pos < html.length) {
    const ws = /^[ \t\r\n\f\uFEFF]+/.exec(html.slice(pos));
    if (ws) {
      pos += ws[0].length;
      continue;
    }
    if (html.startsWith("<!--", pos)) {
      const end = html.indexOf("-->", pos + 4);
      if (end === -1) return { pos, unclosedComment: true };
      pos = end + 3;
      continue;
    }
    break;
  }
  return { pos, unclosedComment: false };
}

/**
 * Injects CSP and an inline runtime script at the earliest safe point in an artboard's HTML.
 * Skips HTML comments so `<!--<head>-->` cannot swallow the meta tag, and never defers CSP past
 * any non-comment markup that appears before `<head>`.
 */
export function injectHead(html: string, scriptSource: string): string {
  const head = `<meta http-equiv="Content-Security-Policy" content="${DESIGN_CSP}"><script>${escapeScript(scriptSource)}</script>`;

  let cursor = 0;
  let doctypeEnd: number | null = null;

  const t0 = skipTrivia(html, cursor);
  if (!t0.unclosedComment) {
    cursor = t0.pos;
    const doctype = DOCTYPE_RE.exec(html.slice(cursor));
    if (doctype) {
      cursor += doctype[0].length;
      doctypeEnd = cursor;
    }
    const t1 = skipTrivia(html, cursor);
    if (!t1.unclosedComment) {
      cursor = t1.pos;
      let htmlEnd: number | null = null;
      const htmlTag = HTML_OPEN_RE.exec(html.slice(cursor));
      if (htmlTag) {
        cursor += htmlTag[0].length;
        htmlEnd = cursor;
      }
      const t2 = skipTrivia(html, cursor);
      if (!t2.unclosedComment) {
        const headTag = HEAD_OPEN_RE.exec(html.slice(t2.pos));
        if (headTag) {
          const at = t2.pos + headTag[0].length;
          return `${html.slice(0, at)}${head}${html.slice(at)}`;
        }
      }
      if (htmlEnd !== null) {
        return `${html.slice(0, htmlEnd)}<head>${head}</head>${html.slice(htmlEnd)}`;
      }
    }
  }

  const at = doctypeEnd ?? 0;
  return `${html.slice(0, at)}<head>${head}</head>${html.slice(at)}`;
}
