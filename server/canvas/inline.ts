/**
 * Inlines a page's local CSS, scripts, images, fonts and media, so it renders in an iframe that
 * can reach nothing. Backed by `parse5` (WHATWG HTML5 AST), `css-tree` (W3C CSS AST), and
 * `magic-string` (lossless byte-exact patching), so HTML/CSS comments and script strings are never
 * mistaken for markup or stylesheet references.
 */
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import * as csstree from "css-tree";
import MagicString from "magic-string";
import mime from "mime";
import { parse, type DefaultTreeAdapterTypes } from "parse5";
import { resolveInside } from "./paths";

/** An asset bigger than this keeps its URL, which the canvas then blocks. */
export const MAX_ASSET_BYTES = 8 * 1024 * 1024;
const MAX_IMPORT_DEPTH = 4;

type HtmlNode = DefaultTreeAdapterTypes.Node;
type HtmlElement = DefaultTreeAdapterTypes.Element;
type HtmlTemplate = DefaultTreeAdapterTypes.Template;
type HtmlParentNode = DefaultTreeAdapterTypes.ParentNode;

export interface InlineResult {
  html: string;
  /** Every local file the page refers to, read or still missing, for versioning. */
  files: string[];
}

/** Local means a relative path: no scheme, no `//host`, no fragment-only or data reference. */
export function isLocalReference(reference: string): boolean {
  const trimmed = reference.trim();
  if (trimmed === "" || trimmed.startsWith("#") || trimmed.startsWith("//")) return false;
  return !/^[a-z][a-z0-9+.-]*:/i.test(trimmed);
}

function stripQuery(reference: string): string {
  return reference.trim().replace(/[?#].*$/, "");
}

function escapeAttribute(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;");
}

function isElement(node: HtmlNode): node is HtmlElement {
  return "tagName" in node;
}

function isTemplate(node: HtmlNode): node is HtmlTemplate {
  return isElement(node) && node.nodeName === "template" && "content" in node;
}

function hasChildNodes(node: HtmlNode): node is HtmlParentNode {
  return "childNodes" in node && Array.isArray(node.childNodes);
}

function walkElements(root: HtmlNode, visit: (element: HtmlElement) => void): void {
  if (isElement(root)) visit(root);
  if (hasChildNodes(root)) {
    for (const child of root.childNodes) walkElements(child, visit);
  }
  if (isTemplate(root)) walkElements(root.content, visit);
}

function attrKey(attr: { name: string; prefix?: string }): string {
  return attr.prefix ? `${attr.prefix}:${attr.name}` : attr.name;
}

function getAttr(element: HtmlElement, name: string): string | null {
  const found = element.attrs.find((attr) => attrKey(attr).toLowerCase() === name.toLowerCase());
  return found ? found.value : null;
}

function rawAttrQuote(html: string, start: number, end: number): '"' | "'" {
  const raw = html.slice(start, end);
  const eq = raw.indexOf("=");
  if (eq < 0) return '"';
  const rhs = raw.slice(eq + 1).trim();
  return rhs.startsWith("'") && rhs.endsWith("'") ? "'" : '"';
}

const ASSET_TAGS = new Set(["img", "source", "video", "audio", "track", "input", "image", "use"]);
const ASSET_ATTRS = new Set(["src", "poster", "href", "xlink:href"]);

/**
 * Inlines a page's local CSS, scripts, images, fonts and media, so it renders in an iframe that
 * can reach nothing. Only files inside `allowedRoot` are read; anything else keeps its URL.
 */
export async function inlineHtml(html: string, htmlFile: string, allowedRoot: string): Promise<InlineResult> {
  const files = new Set<string>();

  async function load(fromDir: string, reference: string): Promise<{ file: string; bytes: Buffer } | null> {
    if (!isLocalReference(reference)) return null;
    let relative: string;
    try {
      relative = decodeURI(stripQuery(reference));
    } catch {
      return null;
    }
    try {
      const file = await resolveInside(allowedRoot, fromDir, relative);
      files.add(file);
      const info = await stat(file);
      if (!info.isFile() || info.size > MAX_ASSET_BYTES) return null;
      return { file, bytes: await readFile(file) };
    } catch (error) {
      // A missing file inside the root is still tracked, so the page reloads once it appears (tweaks.css).
      if ((error as NodeJS.ErrnoException).code === "ENOENT") files.add(path.resolve(fromDir, relative));
      return null;
    }
  }

  async function dataUrl(fromDir: string, reference: string): Promise<string | null> {
    const loaded = await load(fromDir, reference);
    if (!loaded) return null;
    const contentType = mime.getType(loaded.file) ?? "application/octet-stream";
    return `data:${contentType};base64,${loaded.bytes.toString("base64")}`;
  }

  async function inlineCss(
    css: string,
    fromDir: string,
    depth: number,
    context: "stylesheet" | "declarationList" = "stylesheet",
  ): Promise<string> {
    if (!css.trim()) return css;
    let ast: csstree.CssNode;
    try {
      ast = csstree.parse(css, { context, positions: true, parseRulePrelude: false });
    } catch {
      return css;
    }

    type CssEdit = { start: number; end: number; apply: () => Promise<string | null> };
    const edits: CssEdit[] = [];

    csstree.walk(ast, {
      enter(node: csstree.CssNode) {
        if (node.type === "Atrule" && node.name.toLowerCase() === "import") {
          if (depth < MAX_IMPORT_DEPTH && node.loc && node.prelude?.type === "AtrulePrelude") {
            const first = node.prelude.children.first;
            if (first && (first.type === "String" || first.type === "Url")) {
              const reference = first.value;
              const start = node.loc.start.offset;
              const end = node.loc.end.offset;
              const media = first.loc && node.prelude.loc
                ? css.slice(first.loc.end.offset, node.prelude.loc.end.offset).trim()
                : "";
              edits.push({
                start,
                end,
                apply: async () => {
                  const loaded = await load(fromDir, reference);
                  if (!loaded) return null;
                  const inner = await inlineCss(loaded.bytes.toString("utf8"), path.dirname(loaded.file), depth + 1, "stylesheet");
                  return media ? `@media ${media} {\n${inner}\n}` : inner;
                },
              });
            }
          }
          return csstree.walk.skip;
        }
        if (node.type === "Url" && node.loc) {
          const reference = node.value;
          const start = node.loc.start.offset;
          const end = node.loc.end.offset;
          edits.push({
            start,
            end,
            apply: async () => {
              const url = await dataUrl(fromDir, reference);
              return url ? `url("${url}")` : null;
            },
          });
        }
      },
    });

    if (edits.length === 0) return css;
    const patched = new MagicString(css);
    let changed = false;
    for (const edit of edits) {
      const replacement = await edit.apply();
      if (replacement !== null) {
        patched.overwrite(edit.start, edit.end, replacement);
        changed = true;
      }
    }
    return changed ? patched.toString() : css;
  }

  const pageDir = path.dirname(htmlFile);
  const doc = parse(html, { sourceCodeLocationInfo: true });
  const elements: HtmlElement[] = [];
  walkElements(doc, (element) => elements.push(element));

  const patched = new MagicString(html);
  let changed = false;

  for (const element of elements) {
    const loc = element.sourceCodeLocation;
    const startTag = loc?.startTag;
    if (!loc || !startTag) continue;
    const tagName = element.tagName.toLowerCase();
    const attrLocs = loc.attrs ?? {};

    // 1. <link rel="stylesheet|icon">
    if (tagName === "link") {
      const rel = (getAttr(element, "rel") ?? "").toLowerCase().split(/\s+/);
      const href = getAttr(element, "href");
      if (href && rel.includes("stylesheet")) {
        const loaded = await load(pageDir, href);
        let replacement: string | null = null;
        if (!loaded) {
          // A local stylesheet that can't be read would only be blocked by the CSP; leave an empty one.
          if (isLocalReference(href)) replacement = `<style data-dc-href="${escapeAttribute(href)}"></style>`;
        } else {
          const css = await inlineCss(loaded.bytes.toString("utf8"), path.dirname(loaded.file), 0, "stylesheet");
          const media = getAttr(element, "media");
          const mediaAttr = media ? ` media="${escapeAttribute(media)}"` : "";
          replacement = `<style data-dc-href="${escapeAttribute(href)}"${mediaAttr}>\n${css}\n</style>`;
        }
        if (replacement !== null) {
          patched.overwrite(loc.startOffset, loc.endOffset, replacement);
          changed = true;
          continue;
        }
      } else if (href && rel.includes("icon") && attrLocs.href) {
        const url = await dataUrl(pageDir, href);
        if (url) {
          patched.overwrite(attrLocs.href.startOffset, attrLocs.href.endOffset, `href="${escapeAttribute(url)}"`);
          changed = true;
        }
      }
    }

    // 2. <script src="...">...</script>
    if (tagName === "script") {
      const src = getAttr(element, "src");
      const srcLoc = attrLocs.src;
      if (src && srcLoc && loc.endTag) {
        const loaded = await load(pageDir, src);
        if (loaded) {
          const rawStart = html.slice(startTag.startOffset, startTag.endOffset);
          let relStart = srcLoc.startOffset - startTag.startOffset;
          const relEnd = srcLoc.endOffset - startTag.startOffset;
          while (relStart > 0 && /\s/.test(rawStart[relStart - 1]!)) relStart -= 1;
          const openWithoutSrc = `${rawStart.slice(0, relStart)}${rawStart.slice(relEnd)}`;
          const closeIndex = openWithoutSrc.endsWith("/>") ? openWithoutSrc.length - 2 : openWithoutSrc.length - 1;
          const openPatched = `${openWithoutSrc.slice(0, closeIndex)} data-dc-src="${escapeAttribute(src)}">`;
          const code = loaded.bytes.toString("utf8").replace(/<\/script/gi, "<\\/script");
          patched.overwrite(loc.startOffset, loc.endOffset, `${openPatched}\n${code}\n</script>`);
          changed = true;
          continue;
        }
      }
    }

    // 3. <style>...</style>
    if (tagName === "style" && loc.endTag && getAttr(element, "data-dc-href") === null) {
      const contentStart = startTag.endOffset;
      const contentEnd = loc.endTag.startOffset;
      const rawCss = html.slice(contentStart, contentEnd);
      const inlined = await inlineCss(rawCss, pageDir, 0, "stylesheet");
      if (inlined !== rawCss) {
        patched.overwrite(contentStart, contentEnd, inlined);
        changed = true;
      }
    }

    // 4. Asset attributes on media/image/use elements
    if (ASSET_TAGS.has(tagName)) {
      for (const attr of element.attrs) {
        const key = attrKey(attr);
        const lower = key.toLowerCase();
        if (!ASSET_ATTRS.has(lower)) continue;
        const aLoc = attrLocs[lower] ?? attrLocs[key];
        if (!aLoc) continue;
        const url = await dataUrl(pageDir, attr.value);
        if (url) {
          patched.overwrite(aLoc.startOffset, aLoc.endOffset, `${key}="${escapeAttribute(url)}"`);
          changed = true;
        }
      }
    }

    // 5. Inline style="..." attribute
    const styleLoc = attrLocs.style;
    const styleAttr = getAttr(element, "style");
    if (styleLoc && styleAttr !== null && styleAttr.includes("url(")) {
      const quote = rawAttrQuote(html, styleLoc.startOffset, styleLoc.endOffset);
      const inlined = await inlineCss(styleAttr, pageDir, MAX_IMPORT_DEPTH, "declarationList");
      if (inlined !== styleAttr) {
        const escaped = quote === '"' ? inlined.replace(/"/g, "&quot;") : inlined.replace(/'/g, "&#39;");
        patched.overwrite(styleLoc.startOffset, styleLoc.endOffset, `style=${quote}${escaped}${quote}`);
        changed = true;
      }
    }
  }

  return { html: changed ? patched.toString() : html, files: [...files] };
}
