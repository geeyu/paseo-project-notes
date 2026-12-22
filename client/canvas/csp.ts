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

/** Injects CSP and an inline runtime script at the earliest point in an artboard's HTML head. */
export function injectHead(html: string, scriptSource: string): string {
  const head = `<meta http-equiv="Content-Security-Policy" content="${DESIGN_CSP}"><script>${escapeScript(scriptSource)}</script>`;
  const headTag = /<head\b[^>]*>/i.exec(html);
  if (headTag) {
    const at = headTag.index + headTag[0].length;
    return `${html.slice(0, at)}${head}${html.slice(at)}`;
  }
  const htmlTag = /<html\b[^>]*>/i.exec(html);
  if (htmlTag) {
    const at = htmlTag.index + htmlTag[0].length;
    return `${html.slice(0, at)}<head>${head}</head>${html.slice(at)}`;
  }
  const doctype = /^\s*<!doctype[^>]*>/i.exec(html);
  const at = doctype ? doctype[0].length : 0;
  return `${html.slice(0, at)}<head>${head}</head>${html.slice(at)}`;
}
