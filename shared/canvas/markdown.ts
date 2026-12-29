import { Lexer, type Token, type Tokens } from "marked";
import { z } from "zod";

/** Inline span inside a Markdown block: plain text, emphasis, inline code, strikethrough or link. */
export const markdownInlineSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("text"), text: z.string() }),
  z.object({ type: z.literal("strong"), text: z.string() }),
  z.object({ type: z.literal("em"), text: z.string() }),
  z.object({ type: z.literal("code"), text: z.string() }),
  z.object({ type: z.literal("del"), text: z.string() }),
  z.object({ type: z.literal("link"), text: z.string(), href: z.string() }),
]);
export type MarkdownInline = z.infer<typeof markdownInlineSchema>;

export const markdownBlockSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("heading"), level: z.number().int().min(1).max(6), text: z.string(), inlines: z.array(markdownInlineSchema).optional() }),
  z.object({ type: z.literal("paragraph"), text: z.string(), inlines: z.array(markdownInlineSchema).optional() }),
  z.object({ type: z.literal("quote"), text: z.string(), inlines: z.array(markdownInlineSchema).optional() }),
  z.object({ type: z.literal("code"), text: z.string(), lang: z.string().optional() }),
  z.object({ type: z.literal("rule") }),
  z.object({
    type: z.literal("list"),
    ordered: z.boolean(),
    items: z.array(z.string()),
    itemInlines: z.array(z.array(markdownInlineSchema)).optional(),
  }),
  z.object({
    type: z.literal("table"),
    headers: z.array(z.string()),
    rows: z.array(z.array(z.string())),
  }),
]);
export type MarkdownBlock = z.infer<typeof markdownBlockSchema>;

function flattenInlines(tokens: readonly Token[] | undefined, fallback: string): MarkdownInline[] {
  if (!tokens?.length) return fallback ? [{ type: "text", text: fallback }] : [];
  const out: MarkdownInline[] = [];
  for (const token of tokens) {
    switch (token.type) {
      case "strong":
        out.push({ type: "strong", text: (token as Tokens.Strong).text });
        break;
      case "em":
        out.push({ type: "em", text: (token as Tokens.Em).text });
        break;
      case "codespan":
        out.push({ type: "code", text: (token as Tokens.Codespan).text });
        break;
      case "del":
        out.push({ type: "del", text: (token as Tokens.Del).text });
        break;
      case "link": {
        const link = token as Tokens.Link;
        out.push({ type: "link", text: link.text || link.href, href: link.href });
        break;
      }
      case "image": {
        const image = token as Tokens.Image;
        out.push({ type: "text", text: image.text || image.href });
        break;
      }
      case "br":
        out.push({ type: "text", text: "\n" });
        break;
      case "escape":
        out.push({ type: "text", text: (token as Tokens.Escape).text });
        break;
      case "text": {
        const text = token as Tokens.Text;
        if (text.tokens?.length) out.push(...flattenInlines(text.tokens, text.text));
        else if (text.text) out.push({ type: "text", text: text.text });
        break;
      }
      default: {
        const raw = "text" in token && typeof token.text === "string" ? token.text : token.raw;
        if (raw) out.push({ type: "text", text: raw });
        break;
      }
    }
  }
  return out;
}

function listItemText(item: Tokens.ListItem): { text: string; inlines: MarkdownInline[] } {
  const prefix = item.task ? (item.checked ? "☑ " : "☐ ") : "";
  const nestedTokens = item.tokens
    .filter((token) => token.type !== "checkbox")
    .flatMap((token) => ("tokens" in token && Array.isArray(token.tokens) ? (token.tokens as Token[]) : [token]));
  const inlines = flattenInlines(nestedTokens, item.text);
  const text = `${prefix}${item.text.replace(/\s+/g, " ").trim()}`;
  return {
    text,
    inlines: prefix ? [{ type: "text", text: prefix }, ...inlines] : inlines,
  };
}

/**
 * Parses CommonMark / GFM Markdown using `marked`'s `Lexer.lex` into structured blocks
 * (headings, paragraphs, blockquotes, fenced code, rules, ordered/unordered/task lists, and GFM tables).
 */
export function parseMarkdown(source: string): MarkdownBlock[] {
  const tokens = Lexer.lex(source, { gfm: true });
  const blocks: MarkdownBlock[] = [];
  for (const token of tokens) {
    switch (token.type) {
      case "space":
        break;
      case "heading": {
        const heading = token as Tokens.Heading;
        const text = heading.text.trim();
        blocks.push({
          type: "heading",
          level: Math.min(6, Math.max(1, heading.depth)),
          text,
          inlines: flattenInlines(heading.tokens, text),
        });
        break;
      }
      case "paragraph": {
        const paragraph = token as Tokens.Paragraph;
        const text = paragraph.text.replace(/\r?\n/g, " ").trim();
        blocks.push({
          type: "paragraph",
          text,
          inlines: flattenInlines(paragraph.tokens, text),
        });
        break;
      }
      case "blockquote": {
        const quote = token as Tokens.Blockquote;
        const text = quote.text.replace(/\r?\n/g, " ").trim();
        const nested = quote.tokens.flatMap((child) =>
          "tokens" in child && Array.isArray(child.tokens) ? (child.tokens as Token[]) : [child],
        );
        blocks.push({
          type: "quote",
          text,
          inlines: flattenInlines(nested, text),
        });
        break;
      }
      case "code": {
        const code = token as Tokens.Code;
        blocks.push({
          type: "code",
          text: code.text,
          ...(code.lang?.trim() ? { lang: code.lang.trim() } : {}),
        });
        break;
      }
      case "hr":
        blocks.push({ type: "rule" });
        break;
      case "list": {
        const list = token as Tokens.List;
        const mapped = list.items.map(listItemText);
        blocks.push({
          type: "list",
          ordered: list.ordered,
          items: mapped.map((entry) => entry.text),
          itemInlines: mapped.map((entry) => entry.inlines),
        });
        break;
      }
      case "table": {
        const table = token as Tokens.Table;
        blocks.push({
          type: "table",
          headers: table.header.map((cell) => cell.text.trim()),
          rows: table.rows.map((row) => row.map((cell) => cell.text.trim())),
        });
        break;
      }
      case "text": {
        const text = (token as Tokens.Text).text.trim();
        if (text) blocks.push({ type: "paragraph", text, inlines: flattenInlines((token as Tokens.Text).tokens, text) });
        break;
      }
      case "html": {
        const text = token.raw.trim();
        if (text) blocks.push({ type: "paragraph", text });
        break;
      }
      default:
        break;
    }
  }
  return blocks;
}

/** Parses inline `**bold**`, `*italic*`, `` `code` ``, `~~del~~`, and `[label](href)` spans via `marked`'s `Lexer.lexInline`. */
export function parseInline(text: string): MarkdownInline[] {
  if (!text) return [];
  const tokens = Lexer.lexInline(text, { gfm: true });
  return flattenInlines(tokens, text);
}
