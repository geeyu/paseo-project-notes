/**
 * Inlines a page's local CSS, scripts, images, fonts and media, so it renders in an iframe that
 * can reach nothing. Backed by `parse5` (WHATWG HTML5 AST), `css-tree` (W3C CSS AST), and
 * `magic-string` (lossless byte-exact patching), so HTML/CSS comments and script strings are never
 * mistaken for markup or stylesheet references.
 */
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import MagicString from "magic-string";
import mime from "mime";
import pLimit from "p-limit";
import { parse, type DefaultTreeAdapterTypes } from "parse5";
import { parseCss, walkCss, type CssNode } from "./css-ast";
import { resolveInside } from "./paths";

/** An asset bigger than this keeps its URL, which the canvas then blocks. */
export const MAX_ASSET_BYTES = 8 * 1024 * 1024;
const MAX_IMPORT_DEPTH = 4;

type HtmlNode = DefaultTreeAdapterTypes.Node;
type HtmlElement = DefaultTreeAdapterTypes.Element;
type HtmlTemplate = DefaultTreeAdapterTypes.Template;
type HtmlParentNode = DefaultTreeAdapterTypes.ParentNode;

type LoadedAssetResult =
  | { kind: "ok"; file: string; bytes: Buffer }
  | { kind: "missing"; missingPath: string }
  | { kind: "skip"; file?: string };

/**
 * Per-design-view shared memoization cache so multiple artboards sharing `tokens.css`, fonts,
 * or icons read disk, parse CSS ASTs, and base64-encode each asset at most once.
 */
export interface InlineAssetMemo {
  files: Map<string, Promise<LoadedAssetResult>>;
  dataUrls: Map<string, Promise<string | null>>;
  stylesheets: Map<string, Promise<{ css: string; files: string[] }>>;
}

export function createInlineAssetMemo(): InlineAssetMemo {
  return {
    files: new Map(),
    dataUrls: new Map(),
    stylesheets: new Map(),
  };
}

export interface InlineHtmlOptions {
  assetMemo?: InlineAssetMemo;
}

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
export async function inlineHtml(
  html: string,
  htmlFile: string,
  allowedRoot: string,
  options?: InlineHtmlOptions,
): Promise<InlineResult> {
  const files = new Set<string>();
  const memo = options?.assetMemo ?? createInlineAssetMemo();
  const assetLimit = pLimit(8);

  async function loadAssetRaw(fromDir: string, relative: string): Promise<LoadedAssetResult> {
    try {
      const file = await resolveInside(allowedRoot, fromDir, relative);
      const info = await stat(file);
      if (!info.isFile() || info.size > MAX_ASSET_BYTES) return { kind: "skip", file };
      return { kind: "ok", file, bytes: await readFile(file) };
    } catch (error) {
      // A missing file inside the root is still tracked, so the page reloads once it appears (tweaks.css).
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return { kind: "missing", missingPath: path.resolve(fromDir, relative) };
      }
      return { kind: "skip" };
    }
  }

  async function load(
    fromDir: string,
    reference: string,
    fileSink: Set<string>,
  ): Promise<{ file: string; bytes: Buffer } | null> {
    if (!isLocalReference(reference)) return null;
    let relative: string;
    try {
      relative = decodeURI(stripQuery(reference));
    } catch {
      return null;
    }
    const cacheKey = `${allowedRoot}\0${fromDir}\0${relative}`;
    let pending = memo.files.get(cacheKey);
    if (!pending) {
      pending = loadAssetRaw(fromDir, relative);
      memo.files.set(cacheKey, pending);
    }
    const result = await pending;
    if (result.kind === "ok") {
      fileSink.add(result.file);
      return { file: result.file, bytes: result.bytes };
    }
    if (result.kind === "missing") {
      fileSink.add(result.missingPath);
      return null;
    }
    if (result.file) fileSink.add(result.file);
    return null;
  }

  async function dataUrl(fromDir: string, reference: string, fileSink: Set<string>): Promise<string | null> {
    const loaded = await load(fromDir, reference, fileSink);
    if (!loaded) return null;
    let pending = memo.dataUrls.get(loaded.file);
    if (!pending) {
      pending = Promise.resolve().then(() => {
        const contentType = mime.getType(loaded.file) ?? "application/octet-stream";
        return `data:${contentType};base64,${loaded.bytes.toString("base64")}`;
      });
      memo.dataUrls.set(loaded.file, pending);
    }
    return pending;
  }

  async function inlineCss(
    css: string,
    fromDir: string,
    depth: number,
    context: "stylesheet" | "declarationList" = "stylesheet",
    fileSink: Set<string> = files,
  ): Promise<string> {
    if (!css.trim()) return css;
    let ast: CssNode;
    try {
      ast = parseCss(css, { context, positions: true, parseRulePrelude: false });
    } catch {
      return css;
    }

    type CssEdit = { start: number; end: number; apply: () => Promise<string | null> };
    const edits: CssEdit[] = [];

    walkCss(ast, {
      enter(node: CssNode) {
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
                  const loaded = await load(fromDir, reference, fileSink);
                  if (!loaded) return null;
                  const inner = await inlineStylesheetMemoized(loaded, depth + 1, fileSink);
                  return media ? `@media ${media} {\n${inner}\n}` : inner;
                },
              });
            }
          }
          return walkCss.skip;
        }
        if (node.type === "Url" && node.loc) {
          const reference = node.value;
          const start = node.loc.start.offset;
          const end = node.loc.end.offset;
          edits.push({
            start,
            end,
            apply: async () => {
              const url = await dataUrl(fromDir, reference, fileSink);
              return url ? `url("${url}")` : null;
            },
          });
        }
      },
    });

    if (edits.length === 0) return css;
    const replacements = await Promise.all(edits.map((edit) => assetLimit(() => edit.apply())));
    const patched = new MagicString(css);
    let changed = false;
    for (let i = 0; i < edits.length; i += 1) {
      const replacement = replacements[i];
      if (replacement !== null && replacement !== undefined) {
        patched.overwrite(edits[i]!.start, edits[i]!.end, replacement);
        changed = true;
      }
    }
    return changed ? patched.toString() : css;
  }

  async function inlineStylesheetMemoized(
    loaded: { file: string; bytes: Buffer },
    depth: number,
    fileSink: Set<string>,
  ): Promise<string> {
    const cacheKey = `${loaded.file}\0${depth}`;
    let pending = memo.stylesheets.get(cacheKey);
    if (!pending) {
      pending = (async () => {
        const subFiles = new Set<string>();
        const inlined = await inlineCss(loaded.bytes.toString("utf8"), path.dirname(loaded.file), depth, "stylesheet", subFiles);
        return { css: inlined, files: [...subFiles] };
      })();
      memo.stylesheets.set(cacheKey, pending);
    }
    const result = await pending;
    for (const f of result.files) fileSink.add(f);
    return result.css;
  }

  const pageDir = path.dirname(htmlFile);
  const doc = parse(html, { sourceCodeLocationInfo: true });
  const elements: HtmlElement[] = [];
  walkElements(doc, (element) => elements.push(element));

  type HtmlPatchTask = { start: number; end: number; apply: () => Promise<string | null> };
  const tasks: HtmlPatchTask[] = [];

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
        const media = getAttr(element, "media");
        const start = loc.startOffset;
        const end = loc.endOffset;
        tasks.push({
          start,
          end,
          apply: async () => {
            const loaded = await load(pageDir, href, files);
            if (!loaded) {
              // A local stylesheet that can't be read would only be blocked by the CSP; leave an empty one.
              return isLocalReference(href) ? `<style data-dc-href="${escapeAttribute(href)}"></style>` : null;
            }
            const css = await inlineStylesheetMemoized(loaded, 0, files);
            const mediaAttr = media ? ` media="${escapeAttribute(media)}"` : "";
            return `<style data-dc-href="${escapeAttribute(href)}"${mediaAttr}>\n${css}\n</style>`;
          },
        });
        continue;
      } else if (href && rel.includes("icon") && attrLocs.href) {
        const { startOffset, endOffset } = attrLocs.href;
        tasks.push({
          start: startOffset,
          end: endOffset,
          apply: async () => {
            const url = await dataUrl(pageDir, href, files);
            return url ? `href="${escapeAttribute(url)}"` : null;
          },
        });
      }
    }

    // 2. <script src="...">...</script>
    if (tagName === "script") {
      const src = getAttr(element, "src");
      const srcLoc = attrLocs.src;
      if (src && srcLoc && loc.endTag) {
        const start = loc.startOffset;
        const end = loc.endOffset;
        const startTagStart = startTag.startOffset;
        const startTagEnd = startTag.endOffset;
        const srcStart = srcLoc.startOffset;
        const srcEnd = srcLoc.endOffset;
        tasks.push({
          start,
          end,
          apply: async () => {
            const loaded = await load(pageDir, src, files);
            if (!loaded) return null;
            const rawStart = html.slice(startTagStart, startTagEnd);
            let relStart = srcStart - startTagStart;
            const relEnd = srcEnd - startTagStart;
            while (relStart > 0 && /\s/.test(rawStart[relStart - 1]!)) relStart -= 1;
            const openWithoutSrc = `${rawStart.slice(0, relStart)}${rawStart.slice(relEnd)}`;
            const closeIndex = openWithoutSrc.endsWith("/>") ? openWithoutSrc.length - 2 : openWithoutSrc.length - 1;
            const openPatched = `${openWithoutSrc.slice(0, closeIndex)} data-dc-src="${escapeAttribute(src)}">`;
            const code = loaded.bytes.toString("utf8").replace(/<\/script/gi, "<\\/script");
            return `${openPatched}\n${code}\n</script>`;
          },
        });
        continue;
      }
    }

    // 3. <style>...</style>
    if (tagName === "style" && loc.endTag && getAttr(element, "data-dc-href") === null) {
      const contentStart = startTag.endOffset;
      const contentEnd = loc.endTag.startOffset;
      const rawCss = html.slice(contentStart, contentEnd);
      tasks.push({
        start: contentStart,
        end: contentEnd,
        apply: async () => {
          const inlined = await inlineCss(rawCss, pageDir, 0, "stylesheet", files);
          return inlined !== rawCss ? inlined : null;
        },
      });
    }

    // 4. Asset attributes on media/image/use elements
    if (ASSET_TAGS.has(tagName)) {
      for (const attr of element.attrs) {
        const key = attrKey(attr);
        const lower = key.toLowerCase();
        if (!ASSET_ATTRS.has(lower)) continue;
        const aLoc = attrLocs[lower] ?? attrLocs[key];
        if (!aLoc) continue;
        const value = attr.value;
        tasks.push({
          start: aLoc.startOffset,
          end: aLoc.endOffset,
          apply: async () => {
            const url = await dataUrl(pageDir, value, files);
            return url ? `${key}="${escapeAttribute(url)}"` : null;
          },
        });
      }
    }

    // 5. Inline style="..." attribute
    const styleLoc = attrLocs.style;
    const styleAttr = getAttr(element, "style");
    if (styleLoc && styleAttr !== null && styleAttr.includes("url(")) {
      const quote = rawAttrQuote(html, styleLoc.startOffset, styleLoc.endOffset);
      tasks.push({
        start: styleLoc.startOffset,
        end: styleLoc.endOffset,
        apply: async () => {
          const inlined = await inlineCss(styleAttr, pageDir, MAX_IMPORT_DEPTH, "declarationList", files);
          if (inlined === styleAttr) return null;
          const escaped = quote === '"' ? inlined.replace(/"/g, "&quot;") : inlined.replace(/'/g, "&#39;");
          return `style=${quote}${escaped}${quote}`;
        },
      });
    }
  }

  if (tasks.length === 0) return { html, files: [...files] };

  const results = await Promise.all(tasks.map((task) => assetLimit(() => task.apply())));
  const patched = new MagicString(html);
  let changed = false;
  for (let i = 0; i < tasks.length; i += 1) {
    const replacement = results[i];
    if (replacement !== null && replacement !== undefined) {
      patched.overwrite(tasks[i]!.start, tasks[i]!.end, replacement);
      changed = true;
    }
  }

  return { html: changed ? patched.toString() : html, files: [...files] };
}
