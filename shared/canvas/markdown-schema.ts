import { z } from "zod";

/** Inline span inside a Markdown block: plain text, emphasis, inline code, strikethrough or link. */
export const markdownInlineSchema = /* @__PURE__ */ (() => z.discriminatedUnion("type", [
  z.object({ type: z.literal("text"), text: z.string() }),
  z.object({ type: z.literal("strong"), text: z.string() }),
  z.object({ type: z.literal("em"), text: z.string() }),
  z.object({ type: z.literal("code"), text: z.string() }),
  z.object({ type: z.literal("del"), text: z.string() }),
  z.object({ type: z.literal("link"), text: z.string(), href: z.string() }),
]))();
export type MarkdownInline = z.infer<typeof markdownInlineSchema>;

export const markdownBlockSchema = /* @__PURE__ */ (() => z.discriminatedUnion("type", [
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
    headerInlines: z.array(z.array(markdownInlineSchema)).optional(),
    rowInlines: z.array(z.array(z.array(markdownInlineSchema))).optional(),
  }),
]))();
export type MarkdownBlock = z.infer<typeof markdownBlockSchema>;
