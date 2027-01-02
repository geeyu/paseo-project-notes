/**
 * Zero-heavy-dependency HTML tag & CSS custom-property scanner used on the hot server path
 * (`server/canvas/page-ops.ts`) so hot canvas CRUD does not statically pull `parse5` or `css-tree`.
 */

const BLOCKS_DISALLOWED_TAGS = new Set([
  "svg",
  "script",
  "canvas",
  "table",
  "iframe",
  "video",
  "audio",
  "form",
  "input",
  "select",
  "textarea",
  "img",
  "object",
  "embed",
]);

const BLOCKS_COMPLEX_LAYOUT_TAGS = new Set([
  "nav",
  "aside",
  "dialog",
  "details",
  "fieldset",
]);

const STARTER_MAIN_DC_IDS = new Set(["board-root", "spec-root", "screen-root"]);
const RAWTEXT_TAGS = new Set(["script", "style", "textarea", "title"]);

function isAsciiAlpha(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isTagNameChar(code: number): boolean {
  return (
    isAsciiAlpha(code)
    || (code >= 48 && code <= 57)
    || code === 45 // -
    || code === 58 // :
    || code === 95 // _
  );
}

function isSpace(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 12 || code === 13;
}

function findRawtextClose(html: string, fromIndex: number, tag: string): { contentEnd: number; afterClose: number } {
  const needle = `</${tag}`;
  let search = fromIndex;
  while (search < html.length) {
    const idx = html.toLowerCase().indexOf(needle, search);
    if (idx < 0) return { contentEnd: html.length, afterClose: html.length };
    const afterName = idx + needle.length;
    const next = html.charCodeAt(afterName);
    if (afterName >= html.length || isSpace(next) || next === 62 /* > */ || next === 47 /* / */) {
      const gt = html.indexOf(">", afterName);
      return {
        contentEnd: idx,
        afterClose: gt < 0 ? html.length : gt + 1,
      };
    }
    search = afterName;
  }
  return { contentEnd: html.length, afterClose: html.length };
}

/**
 * Lightweight HTML opening-tag scanner that skips comments (`<!-- ... -->`), declarations,
 * quoted `>` characters inside attributes, and rawtext element bodies (`<script>`, `<style>`,
 * `<textarea>`, `<title>`).
 */
function scanHtmlOpeningTags(
  html: string,
  visit: (tag: string, attrs: ReadonlyMap<string, string>, rawContent?: string) => boolean | void,
): void {
  const len = html.length;
  let i = 0;
  while (i < len) {
    const lt = html.indexOf("<", i);
    if (lt < 0 || lt + 1 >= len) break;

    const next = html.charCodeAt(lt + 1);
    if (next === 33 /* ! */) {
      if (html.startsWith("<!--", lt)) {
        const end = html.indexOf("-->", lt + 4);
        if (end < 0) break;
        i = end + 3;
        continue;
      }
      if (html.startsWith("<![CDATA[", lt)) {
        const end = html.indexOf("]]>", lt + 9);
        if (end < 0) break;
        i = end + 3;
        continue;
      }
      const end = html.indexOf(">", lt + 2);
      if (end < 0) break;
      i = end + 1;
      continue;
    }

    if (next === 47 /* / */ || next === 63 /* ? */) {
      const end = html.indexOf(">", lt + 2);
      if (end < 0) break;
      i = end + 1;
      continue;
    }

    if (!isAsciiAlpha(next)) {
      i = lt + 1;
      continue;
    }

    let pos = lt + 2;
    while (pos < len && isTagNameChar(html.charCodeAt(pos))) pos += 1;
    const tag = html.slice(lt + 1, pos).toLowerCase();

    const attrs = new Map<string, string>();
    let selfClosing = false;

    while (pos < len) {
      while (pos < len && isSpace(html.charCodeAt(pos))) pos += 1;
      if (pos >= len) break;

      const ch = html.charCodeAt(pos);
      if (ch === 62 /* > */) {
        pos += 1;
        break;
      }
      if (ch === 47 /* / */) {
        if (pos + 1 < len && html.charCodeAt(pos + 1) === 62 /* > */) {
          selfClosing = true;
          pos += 2;
          break;
        }
        pos += 1;
        continue;
      }

      const nameStart = pos;
      while (pos < len) {
        const c = html.charCodeAt(pos);
        if (isSpace(c) || c === 61 /* = */ || c === 62 /* > */ || c === 47 /* / */) break;
        pos += 1;
      }
      const attrName = html.slice(nameStart, pos).toLowerCase();

      while (pos < len && isSpace(html.charCodeAt(pos))) pos += 1;
      let attrValue = "";
      if (pos < len && html.charCodeAt(pos) === 61 /* = */) {
        pos += 1;
        while (pos < len && isSpace(html.charCodeAt(pos))) pos += 1;
        if (pos < len) {
          const quote = html.charCodeAt(pos);
          if (quote === 34 /* " */ || quote === 39 /* ' */) {
            pos += 1;
            const valStart = pos;
            const closeQuote = html.indexOf(quote === 34 ? '"' : "'", pos);
            if (closeQuote < 0) {
              attrValue = html.slice(valStart);
              pos = len;
            } else {
              attrValue = html.slice(valStart, closeQuote);
              pos = closeQuote + 1;
            }
          } else {
            const valStart = pos;
            while (pos < len) {
              const c = html.charCodeAt(pos);
              if (isSpace(c) || c === 62 /* > */) break;
              pos += 1;
            }
            attrValue = html.slice(valStart, pos);
          }
        }
      }

      if (attrName && !attrs.has(attrName)) {
        attrs.set(attrName, attrValue);
      }
    }

    let rawContent: string | undefined;
    if (!selfClosing && RAWTEXT_TAGS.has(tag)) {
      const closed = findRawtextClose(html, pos, tag);
      rawContent = html.slice(pos, closed.contentEnd);
      i = closed.afterClose;
    } else {
      i = pos;
    }

    if (visit(tag, attrs, rawContent) === false) return;
  }
}

/** Strips CSS `/* ... *\/` comments and single/double-quoted string literals so `var(...)` matches only live CSS tokens. */
function stripCssCommentsAndStrings(css: string): string {
  let out = "";
  let i = 0;
  const len = css.length;
  while (i < len) {
    const ch = css[i]!;
    if (ch === "/" && css[i + 1] === "*") {
      const end = css.indexOf("*/", i + 2);
      if (end < 0) break;
      out += " ";
      i = end + 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i += 1;
      while (i < len) {
        const c = css[i]!;
        if (c === "\\") {
          i += 2;
          continue;
        }
        i += 1;
        if (c === quote) break;
      }
      out += " ";
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function cssBlockUsesVariable(css: string, pattern: RegExp): boolean {
  if (!css || !css.includes("var(") && !css.toLowerCase().includes("var(")) return false;
  return pattern.test(stripCssCommentsAndStrings(css));
}

/** Whether a page's HTML (with inlined `<style>` / `style="..."`) actually reads CSS custom property `name` via `var(...)`. */
export function htmlUsesCssVariable(html: string, name: string): boolean {
  if (!html || !name) return false;
  const pattern = new RegExp(`(?<![A-Za-z0-9_-])var\\(\\s*${escapeRegExp(name)}(?=\\s*[,)])`, "i");
  let found = false;
  scanHtmlOpeningTags(html, (tag, attrs, rawContent) => {
    if (tag === "style" && rawContent && cssBlockUsesVariable(rawContent, pattern)) {
      found = true;
      return false;
    }
    const styleAttr = attrs.get("style");
    if (styleAttr && cssBlockUsesVariable(styleAttr, pattern)) {
      found = true;
      return false;
    }
  });
  return found;
}

/**
 * Returns true when `rawHtml` is safe to edit losslessly in structured `blocks` mode:
 * either explicitly tagged `data-dc-template="blocks-v1"`, or a simple starter skeleton
 * without `<svg>`/`<script>`/`<canvas>`/`<table>`/form/media elements. Complex AI-authored
 * artboards return `false` so blocks mode never silently destroys custom layouts or visuals.
 */
export function isBlocksTemplateHtml(rawHtml: string): boolean {
  if (!rawHtml.trim()) return true;
  let hasDisallowedTag = false;
  let hasComplexLayoutTag = false;
  let hasBlocksTemplateAttr = false;
  let hasStarterMarker = false;
  let hasStarterMainRoot = false;
  let hasBoardDescription = false;

  scanHtmlOpeningTags(rawHtml, (tag, attrs) => {
    if (BLOCKS_DISALLOWED_TAGS.has(tag)) {
      hasDisallowedTag = true;
      return false;
    }
    if (BLOCKS_COMPLEX_LAYOUT_TAGS.has(tag)) {
      hasComplexLayoutTag = true;
    }
    if (attrs.get("data-dc-template") === "blocks-v1") {
      hasBlocksTemplateAttr = true;
    }
    if (attrs.get("data-dc-starter") === "true") {
      hasStarterMarker = true;
    }
    const dcId = attrs.get("data-dc-id");
    if (tag === "main" && dcId && STARTER_MAIN_DC_IDS.has(dcId)) {
      hasStarterMainRoot = true;
    }
    if (dcId === "board-description") {
      hasBoardDescription = true;
    }
  });

  if (hasDisallowedTag) return false;
  if (hasBlocksTemplateAttr) return true;
  if (hasStarterMarker) return true;
  if (hasStarterMainRoot && hasBoardDescription && !hasComplexLayoutTag) return true;
  return false;
}

/** Returns true when `rawHtml` contains inlined preview artifacts (`data-dc-href` or `data-dc-src`). */
export function hasInlinedHtmlArtifacts(rawHtml: string): boolean {
  let found = false;
  scanHtmlOpeningTags(rawHtml, (_tag, attrs) => {
    if (attrs.has("data-dc-href") || attrs.has("data-dc-src")) {
      found = true;
      return false;
    }
  });
  return found;
}
