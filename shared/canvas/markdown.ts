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

function splitTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  return trimmed.split("|").map((cell) => cell.trim());
}

const TABLE_SEP = /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$/;

/**
 * Fallback Markdown parser used when a report supplies raw `markdown` without server-parsed `marked` `blocks`.
 * Server responses from `getReport` always carry `marked`-parsed `blocks`; this keeps desktop and mobile
 * aligned with zero non-host client bundle imports.
 */
export function parseMarkdown(source: string): MarkdownBlock[] {
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  const blocks: MarkdownBlock[] = [];
  let paragraph: string[] = [];
  const flush = () => {
    if (paragraph.length === 0) return;
    blocks.push({ type: "paragraph", text: paragraph.join(" ") });
    paragraph = [];
  };
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    const fence = /^\s*```(\S*)/.exec(line);
    if (fence) {
      flush();
      const lang = fence[1]?.trim() || undefined;
      const code: string[] = [];
      index += 1;
      while (index < lines.length && !/^\s*```/.test(lines[index] ?? "")) {
        code.push(lines[index] ?? "");
        index += 1;
      }
      blocks.push({ type: "code", text: code.join("\n"), ...(lang ? { lang } : {}) });
      continue;
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      flush();
      blocks.push({ type: "heading", level: heading[1]!.length, text: heading[2]!.trim() });
      continue;
    }
    if (/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
      flush();
      blocks.push({ type: "rule" });
      continue;
    }
    const quote = /^\s*>\s?(.*)$/.exec(line);
    if (quote) {
      flush();
      const quoted: string[] = [quote[1] ?? ""];
      while (index + 1 < lines.length && /^\s*>\s?/.test(lines[index + 1] ?? "")) {
        index += 1;
        quoted.push(/^\s*>\s?(.*)$/.exec(lines[index] ?? "")?.[1] ?? "");
      }
      blocks.push({ type: "quote", text: quoted.join(" ") });
      continue;
    }
    if (line.includes("|") && index + 1 < lines.length && TABLE_SEP.test(lines[index + 1] ?? "")) {
      flush();
      const headers = splitTableRow(line);
      index += 1;
      const rows: string[][] = [];
      while (index + 1 < lines.length && (lines[index + 1] ?? "").includes("|") && (lines[index + 1] ?? "").trim() !== "") {
        index += 1;
        rows.push(splitTableRow(lines[index] ?? ""));
      }
      blocks.push({ type: "table", headers, rows });
      continue;
    }
    const bullet = /^\s*[-*+]\s+(.*)$/.exec(line);
    const ordered = /^\s*\d+[.)]\s+(.*)$/.exec(line);
    if (bullet || ordered) {
      flush();
      const isOrdered = ordered !== null;
      const items: string[] = [(bullet?.[1] ?? ordered?.[1] ?? "").trim()];
      while (index + 1 < lines.length) {
        const next = lines[index + 1] ?? "";
        const nextItem = isOrdered ? /^\s*\d+[.)]\s+(.*)$/.exec(next) : /^\s*[-*+]\s+(.*)$/.exec(next);
        if (!nextItem) break;
        index += 1;
        items.push((nextItem[1] ?? "").trim());
      }
      blocks.push({ type: "list", ordered: isOrdered, items });
      continue;
    }
    if (line.trim() === "") {
      flush();
      continue;
    }
    paragraph.push(line.trim());
  }
  flush();
  return blocks;
}

/** Parses inline `**bold**`, `*italic*`, `` `code` ``, `~~del~~`, and `[label](href)` spans when pre-parsed tokens are absent. */
export function parseInline(text: string): MarkdownInline[] {
  const pattern = /(\*\*[^*]+\*\*|`[^`]+`|~~[^~]+~~|\[[^\]]+\]\([^)]+\)|\*[^*\n]+\*)/g;
  const parts = text.split(pattern).filter((part) => part !== "");
  return parts.map((part): MarkdownInline => {
    if (part.startsWith("**") && part.endsWith("**") && part.length > 4) return { type: "strong", text: part.slice(2, -2) };
    if (part.startsWith("`") && part.endsWith("`") && part.length > 2) return { type: "code", text: part.slice(1, -1) };
    if (part.startsWith("~~") && part.endsWith("~~") && part.length > 4) return { type: "del", text: part.slice(2, -2) };
    if (part.startsWith("*") && part.endsWith("*") && part.length > 2) return { type: "em", text: part.slice(1, -1) };
    const link = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(part);
    if (link) return { type: "link", text: link[1]!, href: link[2]! };
    return { type: "text", text: part };
  });
}
