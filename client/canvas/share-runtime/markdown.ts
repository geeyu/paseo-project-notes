/**
 * Self-contained, XSS-safe offline Markdown renderer for exported design share reports.
 * Supports headings, paragraphs, links `[text](url)`, strikethrough `~~del~~`, bold/italic,
 * inline code, fenced code blocks, GFM pipe tables, ordered/unordered/task lists,
 * blockquotes, and horizontal rules. Zero external dependencies.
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

function formatBasicInline(escaped: string): string {
  let out = escaped;
  out = out.replace(/~~([^\n~]+?)~~/g, "<del>$1</del>");
  out = out.replace(/\*\*([^\n*]+?)\*\*/g, "<strong>$1</strong>");
  out = out.replace(/(^|[^\w])__([^\n_]+?)__(?=[^\w]|$)/g, "$1<strong>$2</strong>");
  out = out.replace(/\*([^\n*]+?)\*/g, "<em>$1</em>");
  out = out.replace(/(^|[^\w])_([^\n_]+?)_(?=[^\w]|$)/g, "$1<em>$2</em>");
  return out;
}

/** Renders inline Markdown (code spans, links, strikethrough, bold, italic) with strict HTML escaping. */
export function renderInlineMarkdown(text: string): string {
  const clean = String(text ?? "").replace(/\u0000/g, "");
  const tokens: string[] = [];
  const stash = (html: string): string => {
    const idx = tokens.push(html) - 1;
    return `\u0000T${idx}\u0000`;
  };

  // 1. Protect inline code spans first so inner HTML and Markdown symbols stay literal.
  let work = clean.replace(/(`+)([\s\S]*?)\1/g, (_match, _ticks: string, body: string) => {
    const normalized = body.length >= 2 && body.startsWith(" ") && body.endsWith(" ") && body.trim().length > 0
      ? body.slice(1, -1)
      : body;
    return stash(`<code>${escapeShareHtml(normalized)}</code>`);
  });

  // 2. Parse Markdown links `[label](dest)` (rejecting unsafe protocols like javascript: / data:).
  work = work.replace(/\[([^\]]+)\]\(((?:[^()\n]|\([^()\n]*\))+)\)/g, (_match, rawLabel: string, rawDest: string) => {
    // Strip optional quoted title `[text](url "title")`
    const destPart = rawDest.trim().replace(/\s+(?:"[^"]*"|'[^']*')\s*$/, "");
    const safeUrl = sanitizeMarkdownUrl(destPart);
    const labelHtml = formatBasicInline(escapeShareHtml(rawLabel));
    if (!safeUrl) {
      return stash(labelHtml);
    }
    const isExternal = /^https?:/i.test(safeUrl);
    const attrs = isExternal ? ' target="_blank" rel="noopener noreferrer"' : "";
    return stash(`<a href="${escapeShareHtml(safeUrl)}"${attrs}>${labelHtml}</a>`);
  });

  // 3. Escape all remaining raw HTML, then apply inline emphasis.
  let out = formatBasicInline(escapeShareHtml(work));

  // 4. Restore stashed inline code and link tokens (up to two passes for code inside links).
  for (let pass = 0; pass < 2; pass += 1) {
    out = out.replace(/\u0000T(\d+)\u0000/g, (_m, idxStr: string) => tokens[Number(idxStr)] ?? "");
  }
  return out;
}

function splitTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  const cells: string[] = [];
  let current = "";
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!;
    if (ch === "\\" && trimmed[i + 1] === "|") {
      current += "|";
      i += 1;
    } else if (ch === "|") {
      cells.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  cells.push(current.trim());
  return cells;
}

function parseTableAlignments(separatorLine: string): Array<"left" | "center" | "right" | null> | null {
  if (!/\|/.test(separatorLine)) return null;
  const parts = splitTableRow(separatorLine);
  if (parts.length === 0) return null;
  const aligns: Array<"left" | "center" | "right" | null> = [];
  for (const part of parts) {
    if (!/^:?-{2,}:?$/.test(part)) return null;
    const left = part.startsWith(":");
    const right = part.endsWith(":");
    aligns.push(left && right ? "center" : right ? "right" : left ? "left" : null);
  }
  return aligns;
}

function isBlockStarter(line: string, nextLine: string | undefined): boolean {
  if (/^\s*$/.test(line)) return true;
  if (/^\s*(```|~~~)/.test(line)) return true;
  if (/^#{1,6}\s+/.test(line)) return true;
  if (/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line)) return true;
  if (/^\s*>/.test(line)) return true;
  if (/^\s*(?:[-*+]\s+|\d+[.)]\s+)/.test(line)) return true;
  if (/\|/.test(line) && nextLine !== undefined && parseTableAlignments(nextLine) !== null) return true;
  return false;
}

function renderListItemBody(raw: string): string {
  const taskMatch = /^\[([ xX])\]\s+(.*)$/.exec(raw);
  if (taskMatch) {
    const checked = taskMatch[1]!.toLowerCase() === "x";
    return `<input type="checkbox" disabled${checked ? " checked" : ""}> ${renderInlineMarkdown(taskMatch[2]!.trim())}`;
  }
  return renderInlineMarkdown(raw.trim());
}

const MAX_BLOCKQUOTE_DEPTH = 16;

/** Converts Markdown source into clean, XSS-safe HTML for offline share report viewing. */
export function renderMarkdownToHtml(source: string, depth = 0): string {
  const lines = String(source ?? "").replace(/\u0000/g, "").replace(/\r\n?/g, "\n").split("\n");
  const html: string[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;

    if (/^\s*$/.test(line)) {
      i += 1;
      continue;
    }

    // Fenced code blocks (``` or ~~~)
    const fenceMatch = /^\s*(`{3,}|~{3,})\s*([^\s`~]*)\s*$/.exec(line);
    if (fenceMatch) {
      const markerChar = fenceMatch[1]![0]!;
      const markerLen = fenceMatch[1]!.length;
      const lang = fenceMatch[2] ?? "";
      const closeRe = new RegExp(`^\\s*${markerChar}{${markerLen},}\\s*$`);
      const body: string[] = [];
      i += 1;
      while (i < lines.length && !closeRe.test(lines[i]!)) {
        body.push(lines[i]!);
        i += 1;
      }
      if (i < lines.length) i += 1;
      const langClass = /^[a-zA-Z0-9_+-]+$/.test(lang) ? ` class="language-${escapeShareHtml(lang)}"` : "";
      html.push(`<pre><code${langClass}>${escapeShareHtml(body.join("\n"))}</code></pre>`);
      continue;
    }

    // Headings
    const headingMatch = /^(#{1,6})\s+(.*)$/.exec(line);
    if (headingMatch) {
      const level = headingMatch[1]!.length;
      const content = headingMatch[2]!.replace(/\s+#+\s*$/, "").trim();
      html.push(`<h${level}>${renderInlineMarkdown(content)}</h${level}>`);
      i += 1;
      continue;
    }

    // Horizontal rule
    if (/^\s*(?:-\s*){3,}$|^\s*(?:\*\s*){3,}$|^\s*(?:_\s*){3,}$/.test(line)) {
      html.push("<hr>");
      i += 1;
      continue;
    }

    // Blockquotes (recursively render inner blocks up to a safe nesting depth)
    if (/^\s*>/.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^\s*>/.test(lines[i]!)) {
        quoteLines.push(lines[i]!.replace(/^\s*>\s?/, ""));
        i += 1;
      }
      const inner = depth < MAX_BLOCKQUOTE_DEPTH
        ? renderMarkdownToHtml(quoteLines.join("\n"), depth + 1)
        : `<p>${renderInlineMarkdown(quoteLines.join("\n"))}</p>`;
      html.push(`<blockquote>${inner}</blockquote>`);
      continue;
    }

    // GFM Pipe Tables
    const aligns = /\|/.test(line) && i + 1 < lines.length ? parseTableAlignments(lines[i + 1]!) : null;
    if (aligns) {
      const headers = splitTableRow(line);
      i += 2;
      const rows: string[] = [];
      while (i < lines.length && /\|/.test(lines[i]!) && !/^\s*$/.test(lines[i]!)) {
        const cells = splitTableRow(lines[i]!);
        const colCount = Math.max(headers.length, aligns.length);
        const tds: string[] = [];
        for (let c = 0; c < colCount; c += 1) {
          const align = aligns[c];
          const style = align ? ` style="text-align:${align}"` : "";
          tds.push(`<td${style}>${renderInlineMarkdown(cells[c] ?? "")}</td>`);
        }
        rows.push(`<tr>${tds.join("")}</tr>`);
        i += 1;
      }
      const ths = headers.map((cell, c) => {
        const align = aligns[c];
        const style = align ? ` style="text-align:${align}"` : "";
        return `<th${style}>${renderInlineMarkdown(cell)}</th>`;
      });
      html.push(`<table><thead><tr>${ths.join("")}</tr></thead><tbody>${rows.join("")}</tbody></table>`);
      continue;
    }

    // Lists (unordered & ordered)
    const unorderedMatch = /^\s*[-*+]\s+(.*)$/.exec(line);
    const orderedMatch = /^\s*(\d+)[.)]\s+(.*)$/.exec(line);
    if (unorderedMatch || orderedMatch) {
      const ordered = Boolean(orderedMatch);
      const startNum = ordered ? Number(orderedMatch![1]) : 1;
      const items: string[] = [];
      while (i < lines.length) {
        const cur = lines[i]!;
        const match = ordered ? /^\s*\d+[.)]\s+(.*)$/.exec(cur) : /^\s*[-*+]\s+(.*)$/.exec(cur);
        if (!match) break;
        items.push(`<li>${renderListItemBody(match[1]!)}</li>`);
        i += 1;
      }
      if (ordered) {
        const startAttr = startNum !== 1 ? ` start="${startNum}"` : "";
        html.push(`<ol${startAttr}>${items.join("")}</ol>`);
      } else {
        html.push(`<ul>${items.join("")}</ul>`);
      }
      continue;
    }

    // Paragraphs
    const para: string[] = [];
    while (i < lines.length && !isBlockStarter(lines[i]!, lines[i + 1])) {
      para.push(lines[i]!);
      i += 1;
    }
    if (para.length > 0) {
      html.push(`<p>${para.map(renderInlineMarkdown).join("<br>")}</p>`);
    } else {
      html.push(`<p>${renderInlineMarkdown(line)}</p>`);
      i += 1;
    }
  }

  return html.join("\n");
}
