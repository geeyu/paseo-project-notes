/**
 * Zero-dependency XSS-safe offline Markdown renderer for exported design share reports.
 * Used as a lightweight fallback when a report lacks server-prerendered `contentHtml`, keeping
 * `marked` completely out of the browser share runtime bundle (~64 KB saved per offline export).
 *
 * Supports headings, paragraphs, links `[text](url)` (including balanced parentheses),
 * strikethrough `~~del~~`, bold/italic (preserving `snake_case`), inline code, fenced code blocks,
 * GFM pipe tables (with alignment and escaped `\|`), ordered/unordered/task lists, blockquotes,
 * and horizontal rules. Raw HTML is always escaped and unsafe URL schemes are stripped.
 */

const HTML_ESCAPE_MAP: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

export function escapeShareHtml(value: unknown): string {
  return String(value ?? "").replace(/[&<>"']/g, (ch) => HTML_ESCAPE_MAP[ch] ?? ch);
}

/**
 * Validates and sanitizes a Markdown link destination against XSS protocols.
 * Allows relative paths, hash anchors, and safe web/mail protocols only.
 */
export function sanitizeMarkdownUrl(raw: string): string | null {
  const trimmed = raw.trim().replace(/^<|>$/g, "").trim();
  if (!trimmed || /[\u0000-\u001f\u007f\\]/.test(trimmed)) return null;
  if (trimmed.startsWith("#") || trimmed.startsWith("/") || trimmed.startsWith("./") || trimmed.startsWith("../")) {
    // Reject protocol-relative URLs like //evil.example
    if (trimmed.startsWith("//")) return null;
    return trimmed;
  }
  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(trimmed);
  if (schemeMatch) {
    const scheme = schemeMatch[1]!.toLowerCase();
    if (scheme === "http" || scheme === "https" || scheme === "mailto") {
      return trimmed;
    }
    return null;
  }
  return trimmed;
}

const MAX_BLOCKQUOTE_DEPTH = 16;

function isWordChar(ch: string | undefined): boolean {
  return Boolean(ch && /[A-Za-z0-9_]/.test(ch));
}

function findMatchingBracket(src: string, openIdx: number): number {
  let depth = 0;
  for (let i = openIdx; i < src.length; i += 1) {
    const ch = src[i]!;
    if (ch === "\\" && i + 1 < src.length) {
      i += 1;
      continue;
    }
    if (ch === "`") {
      let tickLen = 1;
      while (i + tickLen < src.length && src[i + tickLen] === "`") tickLen += 1;
      const closeTick = src.indexOf("`".repeat(tickLen), i + tickLen);
      if (closeTick >= 0) {
        i = closeTick + tickLen - 1;
        continue;
      }
    }
    if (ch === "[") depth += 1;
    else if (ch === "]") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function parseLinkDestination(src: string, openParenIdx: number): { url: string; endIdx: number } | null {
  if (src[openParenIdx] !== "(") return null;
  let i = openParenIdx + 1;
  while (i < src.length && (src[i] === " " || src[i] === "\t")) i += 1;
  if (i >= src.length) return null;
  if (src[i] === "<") {
    const closeAngle = src.indexOf(">", i + 1);
    if (closeAngle < 0) return null;
    let end = closeAngle + 1;
    while (end < src.length && src[end] !== ")") end += 1;
    if (end >= src.length) return null;
    return { url: src.slice(i + 1, closeAngle), endIdx: end };
  }
  let depth = 0;
  const start = i;
  for (; i < src.length; i += 1) {
    const ch = src[i]!;
    if (ch === "\\" && i + 1 < src.length) {
      i += 1;
      continue;
    }
    if (ch === "(") {
      depth += 1;
    } else if (ch === ")") {
      if (depth === 0) {
        const raw = src.slice(start, i).trim();
        // Strip optional title after whitespace: (url "title")
        const url = raw.split(/\s+/)[0] ?? "";
        return { url, endIdx: i };
      }
      depth -= 1;
    } else if (ch === "\n") {
      return null;
    }
  }
  return null;
}

function findClosingDelimiter(src: string, delim: string, fromIdx: number, requireNonWordAfter: boolean): number {
  const len = delim.length;
  for (let i = fromIdx; i <= src.length - len; i += 1) {
    const ch = src[i]!;
    if (ch === "\\" && i + 1 < src.length) {
      i += 1;
      continue;
    }
    if (ch === "`") {
      let tickLen = 1;
      while (i + tickLen < src.length && src[i + tickLen] === "`") tickLen += 1;
      const closeTick = src.indexOf("`".repeat(tickLen), i + tickLen);
      if (closeTick >= 0) {
        i = closeTick + tickLen - 1;
        continue;
      }
    }
    if (src.startsWith(delim, i)) {
      if (i === fromIdx) continue;
      if (src[i - 1] === " " || src[i - 1] === "\t") continue;
      if (requireNonWordAfter && isWordChar(src[i + len])) continue;
      if (len === 1 && src[i + 1] === delim) continue;
      return i;
    }
  }
  return -1;
}

function renderInline(src: string, depth: number): string {
  if (!src) return "";
  if (depth > 16) return escapeShareHtml(src);
  let out = "";
  let i = 0;
  const n = src.length;

  while (i < n) {
    const ch = src[i]!;

    // Backslash escape for ASCII punctuation
    if (ch === "\\" && i + 1 < n && /[\\`*_{}[\]()#+\-.!|~<>]/.test(src[i + 1]!)) {
      out += escapeShareHtml(src[i + 1]!);
      i += 2;
      continue;
    }

    // Line break (GFM breaks: true)
    if (ch === "\n") {
      out += "<br>";
      i += 1;
      continue;
    }

    // Inline code span (single or multiple backticks)
    if (ch === "`") {
      let ticks = 1;
      while (i + ticks < n && src[i + ticks] === "`") ticks += 1;
      const fence = "`".repeat(ticks);
      const close = src.indexOf(fence, i + ticks);
      if (close >= 0) {
        let code = src.slice(i + ticks, close);
        if (code.length >= 2 && code.startsWith(" ") && code.endsWith(" ") && /[^ ]/.test(code)) {
          code = code.slice(1, -1);
        }
        out += `<code>${escapeShareHtml(code)}</code>`;
        i = close + ticks;
        continue;
      }
      out += fence;
      i += ticks;
      continue;
    }

    // Image ![alt](url) -> escaped alt text only (no external/data image injection)
    if (ch === "!" && src[i + 1] === "[") {
      const closeBracket = findMatchingBracket(src, i + 1);
      if (closeBracket >= 0 && src[closeBracket + 1] === "(") {
        const dest = parseLinkDestination(src, closeBracket + 1);
        if (dest) {
          out += escapeShareHtml(src.slice(i + 2, closeBracket));
          i = dest.endIdx + 1;
          continue;
        }
      }
    }

    // Link [label](url)
    if (ch === "[") {
      const closeBracket = findMatchingBracket(src, i);
      if (closeBracket >= 0 && src[closeBracket + 1] === "(") {
        const dest = parseLinkDestination(src, closeBracket + 1);
        if (dest) {
          const inner = renderInline(src.slice(i + 1, closeBracket), depth + 1);
          const safeUrl = sanitizeMarkdownUrl(dest.url);
          if (safeUrl) {
            const isExternal = /^https?:/i.test(safeUrl);
            const attrs = isExternal ? ' target="_blank" rel="noopener noreferrer"' : "";
            out += `<a href="${escapeShareHtml(safeUrl)}"${attrs}>${inner}</a>`;
          } else {
            out += inner;
          }
          i = dest.endIdx + 1;
          continue;
        }
      }
    }

    // Strikethrough ~~text~~
    if (ch === "~" && src[i + 1] === "~" && src[i + 2] && src[i + 2] !== " " && src[i + 2] !== "\t") {
      const close = findClosingDelimiter(src, "~~", i + 2, false);
      if (close > i + 2) {
        out += `<del>${renderInline(src.slice(i + 2, close), depth + 1)}</del>`;
        i = close + 2;
        continue;
      }
    }

    // Strong **text** or __text__
    if ((ch === "*" && src[i + 1] === "*") || (ch === "_" && src[i + 1] === "_" && !isWordChar(src[i - 1]))) {
      const delim = ch + ch;
      if (src[i + 2] && src[i + 2] !== " " && src[i + 2] !== "\t") {
        const close = findClosingDelimiter(src, delim, i + 2, ch === "_");
        if (close > i + 2) {
          out += `<strong>${renderInline(src.slice(i + 2, close), depth + 1)}</strong>`;
          i = close + 2;
          continue;
        }
      }
    }

    // Emphasis *text* or _text_
    if ((ch === "*" && src[i + 1] !== "*") || (ch === "_" && src[i + 1] !== "_" && !isWordChar(src[i - 1]))) {
      if (src[i + 1] && src[i + 1] !== " " && src[i + 1] !== "\t") {
        const close = findClosingDelimiter(src, ch, i + 1, ch === "_");
        if (close > i + 1) {
          out += `<em>${renderInline(src.slice(i + 1, close), depth + 1)}</em>`;
          i = close + 1;
          continue;
        }
      }
    }

    out += HTML_ESCAPE_MAP[ch] ?? ch;
    i += 1;
  }

  return out;
}

/** Renders inline Markdown (code spans, links, strikethrough, bold, italic) with strict HTML escaping. */
export function renderInlineMarkdown(text: string): string {
  const clean = String(text ?? "").replace(/\u0000/g, "").replace(/\r\n?/g, "\n");
  if (!clean) return "";
  return renderInline(clean, 0);
}

const HR_RE = /^ {0,3}(?:(\*[ \t]*){3,}|(-[ \t]*){3,}|(_[ \t]*){3,})$/;
const HEADING_RE = /^ {0,3}(#{1,6})(?:[ \t]+(.*))?$/;
const FENCE_RE = /^ {0,3}(`{3,}|~{3,})([^\n]*)$/;
const TABLE_SEP_RE = /^ {0,3}\|?[ \t]*:?-{3,}:?[ \t]*(?:\|[ \t]*:?-{3,}:?[ \t]*)*\|?[ \t]*$/;
const UL_RE = /^([ \t]*)([-*+])[ \t]+(.*)$/;
const OL_RE = /^([ \t]*)(\d{1,9})\.[ \t]+(.*)$/;
const TASK_RE = /^\[([ xX])\][ \t]+([\s\S]*)$/;

function splitTableRow(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
  if (trimmed.endsWith("|") && !trimmed.endsWith("\\|")) trimmed = trimmed.slice(0, -1);
  const cells: string[] = [];
  let cur = "";
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!;
    if (ch === "\\" && trimmed[i + 1] === "|") {
      cur += "|";
      i += 1;
      continue;
    }
    if (ch === "|") {
      cells.push(cur.trim());
      cur = "";
      continue;
    }
    cur += ch;
  }
  cells.push(cur.trim());
  return cells;
}

function parseTableAlignments(sepLine: string): Array<"left" | "center" | "right" | null> {
  return splitTableRow(sepLine).map((cell) => {
    const c = cell.trim();
    const left = c.startsWith(":");
    const right = c.endsWith(":");
    if (left && right) return "center";
    if (right) return "right";
    if (left) return "left";
    return null;
  });
}

function isBlockStart(lines: readonly string[], idx: number): boolean {
  const line = lines[idx] ?? "";
  if (!line.trim()) return true;
  if (FENCE_RE.test(line) || HEADING_RE.test(line) || HR_RE.test(line)) return true;
  if (/^ {0,3}>/.test(line)) return true;
  if (UL_RE.test(line) || OL_RE.test(line)) return true;
  if (line.includes("|") && idx + 1 < lines.length && TABLE_SEP_RE.test(lines[idx + 1]!)) return true;
  return false;
}

function renderBlocks(lines: readonly string[], depth: number): string {
  const html: string[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    if (!line.trim()) {
      i += 1;
      continue;
    }

    // Fenced code block
    const fenceMatch = FENCE_RE.exec(line);
    if (fenceMatch) {
      const markerChar = fenceMatch[1]![0]!;
      const markerLen = fenceMatch[1]!.length;
      const lang = (fenceMatch[2] ?? "").trim().split(/\s+/)[0] ?? "";
      const langClass = /^[a-zA-Z0-9_+-]+$/.test(lang) ? ` class="language-${escapeShareHtml(lang)}"` : "";
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length) {
        const cur = lines[i]!;
        const closeRe = new RegExp(`^ {0,3}${markerChar}{${markerLen},}[ \\t]*$`);
        if (closeRe.test(cur)) {
          i += 1;
          break;
        }
        codeLines.push(cur);
        i += 1;
      }
      html.push(`<pre><code${langClass}>${escapeShareHtml(codeLines.join("\n"))}</code></pre>`);
      continue;
    }

    // ATX Heading
    const headingMatch = HEADING_RE.exec(line);
    if (headingMatch) {
      const level = headingMatch[1]!.length;
      const text = (headingMatch[2] ?? "").replace(/[ \t]+#+[ \t]*$/, "").trim();
      html.push(`<h${level}>${renderInline(text, 0)}</h${level}>`);
      i += 1;
      continue;
    }

    // Horizontal rule
    if (HR_RE.test(line)) {
      html.push("<hr>");
      i += 1;
      continue;
    }

    // Blockquote
    if (/^ {0,3}>/.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^ {0,3}>/.test(lines[i]!)) {
        quoteLines.push(lines[i]!.replace(/^ {0,3}> ?/, ""));
        i += 1;
      }
      if (depth >= MAX_BLOCKQUOTE_DEPTH) {
        const flat = quoteLines.map((l) => l.replace(/^(?:[ \t]*>[ \t]?)+/, "")).join("\n").trim();
        if (flat) html.push(`<p>${renderInline(flat, 0)}</p>`);
      } else {
        const inner = renderBlocks(quoteLines, depth + 1);
        html.push(`<blockquote>${inner}</blockquote>`);
      }
      continue;
    }

    // GFM pipe table
    if (line.includes("|") && i + 1 < lines.length && TABLE_SEP_RE.test(lines[i + 1]!)) {
      const headers = splitTableRow(line);
      const aligns = parseTableAlignments(lines[i + 1]!);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length) {
        const rowLine = lines[i]!;
        if (!rowLine.trim() || !rowLine.includes("|")) break;
        rows.push(splitTableRow(rowLine));
        i += 1;
      }
      const ths = headers.map((cell, c) => {
        const align = aligns[c] ?? null;
        const style = align ? ` style="text-align:${align}"` : "";
        return `<th${style}>${renderInline(cell, 0)}</th>`;
      });
      const trs = rows.map((row) => {
        const tds = headers.map((_, c) => {
          const align = aligns[c] ?? null;
          const style = align ? ` style="text-align:${align}"` : "";
          return `<td${style}>${renderInline(row[c] ?? "", 0)}</td>`;
        });
        return `<tr>${tds.join("")}</tr>`;
      });
      html.push(`<table><thead><tr>${ths.join("")}</tr></thead><tbody>${trs.join("")}</tbody></table>`);
      continue;
    }

    // Ordered / unordered / task list
    const ulMatch = UL_RE.exec(line);
    const olMatch = ulMatch ? null : OL_RE.exec(line);
    if (ulMatch || olMatch) {
      const ordered = Boolean(olMatch);
      const baseIndent = (ulMatch ? ulMatch[1]! : olMatch![1]!).length;
      const startNum = olMatch ? Number(olMatch[2]) : 1;
      const itemsHtml: string[] = [];

      while (i < lines.length) {
        const cur = lines[i]!;
        const match = ordered ? OL_RE.exec(cur) : UL_RE.exec(cur);
        if (!match || match[1]!.length !== baseIndent) break;
        const firstText = match[3] ?? "";
        const contLines: string[] = [];
        i += 1;
        while (i < lines.length) {
          const next = lines[i]!;
          if (!next.trim()) break;
          const nextUl = UL_RE.exec(next);
          const nextOl = OL_RE.exec(next);
          if ((nextUl && nextUl[1]!.length <= baseIndent) || (nextOl && nextOl[1]!.length <= baseIndent)) {
            break;
          }
          if (/^[ \t]{2,}/.test(next)) {
            contLines.push(next.slice(Math.min(next.search(/\S/), baseIndent + 2)));
            i += 1;
          } else {
            break;
          }
        }
        const taskMatch = !ordered ? TASK_RE.exec(firstText) : null;
        const checkbox = taskMatch
          ? `<input type="checkbox" disabled${taskMatch[1]!.toLowerCase() === "x" ? " checked" : ""}> `
          : "";
        const headText = taskMatch ? taskMatch[2]! : firstText;
        let itemBody = renderInline(headText, 0);
        if (contLines.length > 0 && depth < MAX_BLOCKQUOTE_DEPTH) {
          const nested = renderBlocks(contLines, depth + 1);
          if (nested) itemBody += nested;
        }
        itemsHtml.push(`<li>${checkbox}${itemBody}</li>`);
      }

      if (ordered) {
        const startAttr = Number.isFinite(startNum) && startNum !== 1 ? ` start="${startNum}"` : "";
        html.push(`<ol${startAttr}>${itemsHtml.join("")}</ol>`);
      } else {
        html.push(`<ul>${itemsHtml.join("")}</ul>`);
      }
      continue;
    }

    // Paragraph (collect consecutive non-block lines)
    const paraLines: string[] = [line];
    i += 1;
    while (i < lines.length && !isBlockStart(lines, i)) {
      paraLines.push(lines[i]!);
      i += 1;
    }
    html.push(`<p>${renderInline(paraLines.join("\n"), 0)}</p>`);
  }

  return html.join("\n");
}

/** Converts Markdown source into clean, XSS-safe HTML for offline share report viewing. */
export function renderMarkdownToHtml(source: string): string {
  const clean = String(source ?? "").replace(/\u0000/g, "").replace(/\r\n?/g, "\n");
  if (!clean.trim()) return "";
  return renderBlocks(clean.split("\n"), 0);
}
