/**
 * Edits one element's inline style or text node in a design's HTML source without reformatting anything else.
 * Backed by `parse5` (WHATWG HTML5 parser with `sourceCodeLocationInfo`), `magic-string` (lossless byte-exact
 * patching), `entities` (full WHATWG HTML5 named & numeric entities), and `css-tree` (CSS declaration parser).
 */
import { decodeHTMLStrict } from "entities";
import MagicString from "magic-string";
import { parse, type DefaultTreeAdapterTypes } from "parse5";
import { generateCss, parseCss } from "./css-ast";

export interface Attribute {
  name: string;
  /** The raw value as written, entities and all. */
  value: string;
  quote: '"' | "'" | "";
  /** The whole attribute, name to closing quote. */
  start: number;
  end: number;
}

export interface StartTag {
  name: string;
  start: number;
  /** Just past the closing `>`. */
  end: number;
  selfClosing: boolean;
  attributes: Attribute[];
}

type Node = DefaultTreeAdapterTypes.Node;
type Element = DefaultTreeAdapterTypes.Element;
type TextNode = DefaultTreeAdapterTypes.TextNode;
type Template = DefaultTreeAdapterTypes.Template;
type ParentNode = DefaultTreeAdapterTypes.ParentNode;

const SPACE = /\s/;

function isElement(node: Node): node is Element {
  return "tagName" in node;
}

function isTextNode(node: Node): node is TextNode {
  return node.nodeName === "#text";
}

function isTemplate(node: Node): node is Template {
  return isElement(node) && node.nodeName === "template" && "content" in node;
}

function hasChildNodes(node: Node): node is ParentNode {
  return "childNodes" in node && Array.isArray(node.childNodes);
}

/** Extracts raw attribute name, value, and quote style from its exact slice in the HTML source. */
function parseRawAttribute(html: string, name: string, start: number, end: number): Attribute {
  const raw = html.slice(start, end);
  const eq = raw.indexOf("=");
  if (eq < 0) return { name, value: "", quote: "", start, end };
  let i = eq + 1;
  while (i < raw.length && SPACE.test(raw[i]!)) i++;
  const rhs = raw.slice(i);
  const first = rhs[0];
  if ((first === '"' || first === "'") && rhs.length >= 2 && rhs.endsWith(first)) {
    return { name, value: rhs.slice(1, -1), quote: first, start, end };
  }
  return { name, value: rhs, quote: "", start, end };
}

function toStartTag(html: string, element: Element): StartTag | null {
  const loc = element.sourceCodeLocation;
  const startTag = loc?.startTag;
  if (!startTag) return null;
  const start = startTag.startOffset;
  const end = startTag.endOffset;
  const selfClosing = html.slice(start, end).endsWith("/>");
  const attrEntries = Object.entries(loc.attrs ?? {}).sort((a, b) => a[1].startOffset - b[1].startOffset);
  const attributes = attrEntries.map(([name, attrLoc]) =>
    parseRawAttribute(html, name.toLowerCase(), attrLoc.startOffset, attrLoc.endOffset),
  );
  return {
    name: element.tagName.toLowerCase(),
    start,
    end,
    selfClosing,
    attributes,
  };
}

function walkElements(root: Node, visit: (element: Element) => void): void {
  if (isElement(root)) visit(root);
  if (hasChildNodes(root)) {
    for (const child of root.childNodes) walkElements(child, visit);
  }
  if (isTemplate(root)) walkElements(root.content, visit);
}

export function scanStartTags(html: string): StartTag[] {
  const doc = parse(html, { sourceCodeLocationInfo: true });
  const tags: StartTag[] = [];
  walkElements(doc, (element) => {
    const tag = toStartTag(html, element);
    if (tag) tags.push(tag);
  });
  tags.sort((a, b) => a.start - b.start);
  return tags;
}

export function findByDcId(html: string, dcId: string): StartTag[] {
  return scanStartTags(html).filter((tag) => tag.attributes.some((attr) => attr.name === "data-dc-id" && attr.value === dcId));
}

/** Splits `a: b; c: url(x;y)` into declarations, keeping semicolons inside parentheses and quotes. */
export function splitDeclarations(style: string): string[] {
  const parts: string[] = [];
  const ast = parseCss(style, { context: "declarationList", parseValue: false });
  if (ast.type !== "DeclarationList") return parts;
  ast.children.forEach((node) => {
    if (node.type !== "Declaration") return;
    const trimmedName = node.property.trim();
    if (!trimmedName) return;
    const rawValue = node.value.type === "Raw" ? node.value.value : generateCss(node.value);
    const trimmedValue = rawValue.trim();
    const important = node.important
      ? (typeof node.important === "string" ? ` !${node.important}` : " !important")
      : "";
    parts.push(`${trimmedName}: ${trimmedValue}${important}`);
  });
  return parts;
}

function propertyOf(declaration: string): string {
  return declaration.slice(0, declaration.indexOf(":")).trim().toLowerCase();
}

/**
 * Sets (or, with an empty value, removes) properties in one tag's style attribute and returns the
 * new HTML. Everything outside that attribute stays byte for byte.
 */
export function setInlineStyle(html: string, tag: StartTag, properties: Readonly<Record<string, string>>): string {
  const style = tag.attributes.find((attr) => attr.name === "style");
  const names = Object.keys(properties).map((name) => name.toLowerCase());
  const kept = (style ? splitDeclarations(style.value) : []).filter((declaration) => !names.includes(propertyOf(declaration)));
  for (const [name, value] of Object.entries(properties)) if (value !== "") kept.push(`${name}: ${value}`);
  const value = kept.join("; ");
  const s = new MagicString(html);
  if (style) {
    if (!value) {
      let from = style.start;
      while (from > tag.start && SPACE.test(html[from - 1]!)) from--;
      s.remove(from, style.end);
      return s.toString();
    }
    const quote = style.quote || '"';
    s.overwrite(style.start, style.end, `style=${quote}${value}${quote}`);
    return s.toString();
  }
  if (!value) return html;
  const at = tag.selfClosing ? tag.end - 2 : tag.end - 1;
  s.appendLeft(at, ` style="${value}"`);
  return s.toString();
}

// ---- Text --------------------------------------------------------------------------------

const ENTITY_PATTERN = /^&(?:#(\d{1,7})|#[xX]([0-9a-fA-F]{1,6})|([A-Za-z][A-Za-z0-9]{1,31}));/;

/**
 * Decodes a run of source text using full WHATWG HTML5 entities (`entities`), remembering where each
 * decoded UTF-16 code unit came from. An unrecognized `&name;` decodes to one character at a position
 * listed in `unknown`.
 */
export function decodeText(source: string): { text: string; offsets: number[]; unknown: number[] } {
  let text = "";
  const offsets: number[] = [];
  const unknown: number[] = [];
  let i = 0;
  while (i < source.length) {
    const char = source[i]!;
    if (char === "\r") {
      // The browser reads CRLF and CR as LF.
      offsets.push(i);
      text += "\n";
      i += source[i + 1] === "\n" ? 2 : 1;
      continue;
    }
    if (char === "&") {
      const match = ENTITY_PATTERN.exec(source.slice(i, i + 40));
      if (match) {
        const token = match[0];
        let decoded: string | undefined;
        if (match[1] !== undefined) {
          decoded = String.fromCodePoint(Math.min(0x10ffff, Number(match[1])));
        } else if (match[2] !== undefined) {
          decoded = String.fromCodePoint(Math.min(0x10ffff, parseInt(match[2], 16)));
        } else {
          const candidate = decodeHTMLStrict(token);
          if (candidate !== token) decoded = candidate;
        }
        if (decoded !== undefined) {
          for (let k = 0; k < decoded.length; k++) offsets.push(i);
          text += decoded;
          i += token.length;
          continue;
        }
        unknown.push(text.length);
        offsets.push(i);
        text += "\ufffd";
        i += token.length;
        continue;
      }
    }
    offsets.push(i);
    text += char;
    i++;
  }
  offsets.push(source.length);
  return { text, offsets, unknown };
}

/** Whether decoded source text reads as `shown`, an unknown entity matching any one character. */
function sameText(decoded: { text: string; unknown: number[] }, shown: string): boolean {
  if (decoded.unknown.length === 0) return decoded.text === shown;
  if (decoded.text.length !== shown.length) return false;
  const wild = new Set(decoded.unknown);
  for (let i = 0; i < shown.length; i++) if (!wild.has(i) && decoded.text[i] !== shown[i]) return false;
  return true;
}

export function escapeText(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/\u00a0/g, "&nbsp;");
}

export interface TextLocation {
  dcId?: string;
  path: readonly number[];
  index: number;
}

/** Why a text edit could not be placed in the source. */
export class TextNotFoundError extends Error {}

/** The [start, end) source range of one text node, found via the WHATWG HTML5 DOM tree. */
export function findText(html: string, target: TextLocation): { start: number; end: number } {
  const doc = parse(html, { sourceCodeLocationInfo: true });
  let root: Element | undefined;

  if (target.dcId !== undefined) {
    const matches: Element[] = [];
    walkElements(doc, (element) => {
      if (!element.sourceCodeLocation?.startTag) return;
      const attr = element.attrs.find((candidate) => candidate.name === "data-dc-id");
      if (attr && attr.value === target.dcId) matches.push(element);
    });
    if (matches.length === 0) throw new TextNotFoundError(`No element with data-dc-id="${target.dcId}"`);
    if (matches.length > 1) throw new TextNotFoundError(`${matches.length} elements share data-dc-id="${target.dcId}"`);
    root = matches[0];
  } else {
    walkElements(doc, (element) => {
      if (!root && element.tagName.toLowerCase() === "body" && element.sourceCodeLocation?.startTag) {
        root = element;
      }
    });
    if (!root) throw new TextNotFoundError("The page has no <body> tag");
  }
  if (!root) throw new TextNotFoundError("The element is not in the page's source");

  let current: Element = root;
  for (const step of target.path) {
    const child: Element | undefined = current.childNodes.filter(isElement)[step];
    if (!child) throw new TextNotFoundError("The element is not in the page's source");
    current = child;
  }

  const textNode = current.childNodes.filter(isTextNode)[target.index];
  const loc = textNode?.sourceCodeLocation;
  if (!loc) throw new TextNotFoundError("The text is not in the page's source");
  return { start: loc.startOffset, end: loc.endOffset };
}

/**
 * Replaces one text node's text. Only the changed middle is rewritten, so entities and whitespace
 * around the edit stay as they were. Refuses when the source text is not what the canvas showed.
 */
export function replaceText(html: string, target: TextLocation, before: string, after: string): string {
  const run = findText(html, target);
  const decoded = decodeText(html.slice(run.start, run.end));
  const { offsets } = decoded;
  if (!sameText(decoded, before)) throw new TextNotFoundError("The text in the page's source is not the text on the canvas");
  let prefix = 0;
  while (prefix < before.length && prefix < after.length && before[prefix] === after[prefix]) prefix++;
  let suffix = 0;
  while (
    suffix < before.length - prefix &&
    suffix < after.length - prefix &&
    before[before.length - 1 - suffix] === after[after.length - 1 - suffix]
  ) suffix++;
  // An entity that decodes to two UTF-16 units is all or nothing: widen the change to whole entities.
  let keepFrom = prefix;
  while (keepFrom > 0 && offsets[keepFrom] === offsets[keepFrom - 1]) keepFrom--;
  let keepTo = before.length - suffix;
  while (keepTo > 0 && keepTo < before.length && offsets[keepTo] === offsets[keepTo - 1]) keepTo++;
  const from = offsets[keepFrom]!;
  const to = offsets[keepTo]!;
  const middle = after.slice(keepFrom, after.length - (before.length - keepTo));
  const s = new MagicString(html);
  const start = run.start + from;
  const end = run.start + to;
  const replacement = escapeText(middle);
  if (start === end) s.appendLeft(start, replacement);
  else s.overwrite(start, end, replacement);
  return s.toString();
}
