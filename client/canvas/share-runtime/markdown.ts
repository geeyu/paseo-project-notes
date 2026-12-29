import { Lexer, type Token, type Tokens } from "marked";

/**
 * XSS-safe offline Markdown renderer powered by `marked`'s `Lexer` for exported design share reports.
 * Renders headings, paragraphs, links `[text](url)`, strikethrough `~~del~~`, bold/italic, inline code,
 * fenced code blocks, GFM pipe tables (with column alignment), ordered/unordered/task lists, blockquotes,
 * and horizontal rules. Raw HTML tokens are always escaped and unsafe URL schemes are stripped.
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

function renderInlineTokens(tokens: readonly Token[] | undefined, fallback = ""): string {
  if (!tokens?.length) return escapeShareHtml(fallback);
  let out = "";
  for (const token of tokens) {
    switch (token.type) {
      case "strong": {
        const strong = token as Tokens.Strong;
        out += `<strong>${renderInlineTokens(strong.tokens, strong.text)}</strong>`;
        break;
      }
      case "em": {
        const em = token as Tokens.Em;
        out += `<em>${renderInlineTokens(em.tokens, em.text)}</em>`;
        break;
      }
      case "del": {
        const del = token as Tokens.Del;
        out += `<del>${renderInlineTokens(del.tokens, del.text)}</del>`;
        break;
      }
      case "codespan": {
        const code = token as Tokens.Codespan;
        out += `<code>${escapeShareHtml(code.text)}</code>`;
        break;
      }
      case "link": {
        const link = token as Tokens.Link;
        const safeUrl = sanitizeMarkdownUrl(link.href ?? "");
        const inner = renderInlineTokens(link.tokens, link.text || "");
        if (!safeUrl) {
          out += inner;
          break;
        }
        const isExternal = /^https?:/i.test(safeUrl);
        const attrs = isExternal ? ' target="_blank" rel="noopener noreferrer"' : "";
        out += `<a href="${escapeShareHtml(safeUrl)}"${attrs}>${inner}</a>`;
        break;
      }
      case "image": {
        const img = token as Tokens.Image;
        out += escapeShareHtml(img.text || "");
        break;
      }
      case "br":
        out += "<br>";
        break;
      case "escape":
        out += escapeShareHtml((token as Tokens.Escape).text);
        break;
      case "html":
        // Never allow raw HTML tags (<script>, <img onerror=...>, etc.) through unescaped.
        out += escapeShareHtml(token.raw);
        break;
      case "text": {
        const text = token as Tokens.Text;
        if (text.tokens?.length) out += renderInlineTokens(text.tokens, text.text);
        else out += escapeShareHtml(text.text);
        break;
      }
      default: {
        const raw = "text" in token && typeof token.text === "string" ? token.text : token.raw;
        out += escapeShareHtml(raw);
        break;
      }
    }
  }
  return out;
}

/** Renders inline Markdown (code spans, links, strikethrough, bold, italic) with strict HTML escaping. */
export function renderInlineMarkdown(text: string): string {
  const clean = String(text ?? "").replace(/\u0000/g, "");
  if (!clean) return "";
  const tokens = Lexer.lexInline(clean, { gfm: true, breaks: true });
  return renderInlineTokens(tokens, clean);
}

function renderListItem(item: Tokens.ListItem, depth: number): string {
  const checkbox = item.task ? `<input type="checkbox" disabled${item.checked ? " checked" : ""}> ` : "";
  const parts: string[] = [];
  for (const child of item.tokens) {
    if (child.type === "checkbox" || child.type === "space") continue;
    if (child.type === "text") {
      const text = child as Tokens.Text;
      parts.push(renderInlineTokens(text.tokens, text.text));
    } else if (child.type === "paragraph" && !item.loose) {
      const para = child as Tokens.Paragraph;
      parts.push(renderInlineTokens(para.tokens, para.text));
    } else {
      const rendered = renderBlockToken(child, depth + 1);
      if (rendered) parts.push(rendered);
    }
  }
  return `<li>${checkbox}${parts.join("")}</li>`;
}

function renderBlockToken(token: Token, depth: number): string {
  switch (token.type) {
    case "space":
      return "";
    case "heading": {
      const heading = token as Tokens.Heading;
      const level = Math.min(6, Math.max(1, heading.depth));
      return `<h${level}>${renderInlineTokens(heading.tokens, heading.text)}</h${level}>`;
    }
    case "paragraph": {
      const para = token as Tokens.Paragraph;
      return `<p>${renderInlineTokens(para.tokens, para.text)}</p>`;
    }
    case "hr":
      return "<hr>";
    case "code": {
      const code = token as Tokens.Code;
      const lang = (code.lang ?? "").trim().split(/\s+/)[0] ?? "";
      const langClass = /^[a-zA-Z0-9_+-]+$/.test(lang) ? ` class="language-${escapeShareHtml(lang)}"` : "";
      return `<pre><code${langClass}>${escapeShareHtml(code.text)}</code></pre>`;
    }
    case "blockquote": {
      const quote = token as Tokens.Blockquote;
      if (depth >= MAX_BLOCKQUOTE_DEPTH) {
        return `<p>${renderInlineMarkdown(quote.text.trim())}</p>`;
      }
      const inner = renderBlockTokens(quote.tokens, depth + 1);
      return `<blockquote>${inner}</blockquote>`;
    }
    case "table": {
      const table = token as Tokens.Table;
      const ths = table.header.map((cell, c) => {
        const align = table.align[c] ?? cell.align;
        const style = align ? ` style="text-align:${align}"` : "";
        return `<th${style}>${renderInlineTokens(cell.tokens, cell.text)}</th>`;
      });
      const rows = table.rows.map((row) => {
        const tds = row.map((cell, c) => {
          const align = table.align[c] ?? cell.align;
          const style = align ? ` style="text-align:${align}"` : "";
          return `<td${style}>${renderInlineTokens(cell.tokens, cell.text)}</td>`;
        });
        return `<tr>${tds.join("")}</tr>`;
      });
      return `<table><thead><tr>${ths.join("")}</tr></thead><tbody>${rows.join("")}</tbody></table>`;
    }
    case "list": {
      const list = token as Tokens.List;
      if (depth >= MAX_BLOCKQUOTE_DEPTH) {
        const plain = list.items.map(item => `<li>${renderInlineMarkdown(item.text.trim())}</li>`).join("");
        return list.ordered ? `<ol>${plain}</ol>` : `<ul>${plain}</ul>`;
      }
      const items = list.items.map((item) => renderListItem(item, depth)).join("");
      if (list.ordered) {
        const startAttr = typeof list.start === "number" && list.start !== 1 ? ` start="${list.start}"` : "";
        return `<ol${startAttr}>${items}</ol>`;
      }
      return `<ul>${items}</ul>`;
    }
    case "html": {
      const trimmed = token.raw.trim();
      return trimmed ? `<p>${escapeShareHtml(trimmed)}</p>` : "";
    }
    case "text": {
      const text = token as Tokens.Text;
      const body = renderInlineTokens(text.tokens, text.text);
      return body ? `<p>${body}</p>` : "";
    }
    default:
      return "";
  }
}

function renderBlockTokens(tokens: readonly Token[], depth: number): string {
  const html: string[] = [];
  for (const token of tokens) {
    const rendered = renderBlockToken(token, depth);
    if (rendered) html.push(rendered);
  }
  return html.join("\n");
}

/** Converts Markdown source into clean, XSS-safe HTML for offline share report viewing. */
export function renderMarkdownToHtml(source: string): string {
  const clean = String(source ?? "").replace(/\u0000/g, "");
  if (!clean.trim()) return "";
  const tokens = Lexer.lex(clean, { gfm: true, breaks: true });
  return renderBlockTokens(tokens, 0);
}
