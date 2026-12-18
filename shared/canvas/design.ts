import { z } from "zod";
import { tweaksListSchema } from "./tweaks";

/** Everything the plugin reads or writes lives under this folder of the workspace. */
export const DESIGN_DIR = "design";
/** Marks a workspace that uses the canvas; its agents get the design tools. */
export const CANVAS_FILE = "canvas.json";
export const MANIFEST_FILE = "design.json";
export const COMMENTS_FILE = "comments.json";
export const README_FILE = "README.md";
/** Deleted designs are moved here, so a deletion can be undone by moving the folder back. */
export const TRASH_DIR = ".trash";

/** Artboard sizes in CSS pixels. A design may use any size; these are the presets agents are told about. */
export const SIZE_PRESETS = {
  desktop: { width: 1440, height: 900 },
  tablet: { width: 834, height: 1194 },
  mobile: { width: 390, height: 844 },
} as const;

const SLUG = /^[a-z0-9][a-z0-9-]{0,62}$/;

export const slugSchema = z
  .string()
  .regex(SLUG, "Use lowercase letters, digits and dashes, starting with a letter or digit (at most 63)");

export const designKindSchema = z.enum(["prototype", "wireframe", "one-pager", "slides", "other", "report"]);
export type DesignKind = z.infer<typeof designKindSchema>;

export const artboardKindSchema = z.enum(["html", "image"]);
export type ArtboardKind = z.infer<typeof artboardKindSchema>;

/** An HTML page next to design.json, or an image under references/. */
const ARTBOARD_FILE = /^[A-Za-z0-9][A-Za-z0-9._-]*(?:\/[A-Za-z0-9][A-Za-z0-9._-]*)*\.(?:html|webp)$/;
const HTML_FILE = /^[A-Za-z0-9][A-Za-z0-9._-]*\.html$/;
const IMAGE_FILE = /^references\/[A-Za-z0-9][A-Za-z0-9._-]*\.webp$/;

export const artboardSchema = z.object({
  id: slugSchema,
  title: z.string().min(1).max(120),
  /** The page (.html) or reference image (references/*.webp) in the design folder; checked against `kind`. */
  file: z
    .string()
    .regex(ARTBOARD_FILE, "An .html page, or references/<id>.webp for an image artboard"),
  /** An image artboard shows the file itself and has no page; absent means "html". */
  kind: artboardKindSchema.optional(),
  /** The artboard this one belongs beside, such as a reference image next to the screen it was taken from. */
  pairWith: slugSchema.optional(),
  /** A line about the artboard shown on the canvas, e.g. how a reference image was captured. */
  note: z.string().max(4000).optional(),
  width: z.number().int().min(160).max(4096),
  /** A fixed screen height; omit it to show the whole page at its own height. */
  height: z.number().int().min(120).max(8192).optional(),
  /** Variants of one screen share a group and sit side by side in one row. */
  group: z.string().min(1).max(120).optional(),
  /** Where the user dragged the artboard on the canvas; without these it is laid out automatically. */
  x: z.number().int().min(-1_000_000).max(1_000_000).optional(),
  y: z.number().int().min(-1_000_000).max(1_000_000).optional(),
});
export type Artboard = z.infer<typeof artboardSchema>;
/** An image artboard shows its WebP file; every other one is an HTML page. */
export function artboardKind(artboard: Artboard): ArtboardKind {
  return artboard.kind ?? "html";
}

export const manifestSchema = z
  .object({
    version: z.literal(1),
    title: z.string().min(1).max(200),
    kind: designKindSchema,
    description: z.string().max(4000).optional(),
    artboards: z.array(artboardSchema).min(1).max(48),
    /** Controls the canvas shows beside the design, each driving a CSS custom property. */
    tweaks: tweaksListSchema.optional(),
  })
  .superRefine((manifest, ctx) => {
    const ids = new Set<string>();
    const files = new Set<string>();
    manifest.artboards.forEach((artboard, index) => {
      if (ids.has(artboard.id)) {
        ctx.addIssue({ code: "custom", path: ["artboards", index, "id"], message: `Duplicate artboard id ${artboard.id}` });
      }
      if (artboard.kind === "image") {
        if (!IMAGE_FILE.test(artboard.file)) {
          ctx.addIssue({ code: "custom", path: ["artboards", index, "file"], message: `An image artboard uses references/<id>.webp, not ${artboard.file}` });
        }
      } else {
        if (!HTML_FILE.test(artboard.file)) {
          ctx.addIssue({ code: "custom", path: ["artboards", index, "file"], message: `An html artboard uses an .html file name in the design folder, without a path: ${artboard.file}` });
        }
        if (files.has(artboard.file)) {
          ctx.addIssue({ code: "custom", path: ["artboards", index, "file"], message: `Two artboards use ${artboard.file}` });
        }
        files.add(artboard.file);
      }
      ids.add(artboard.id);
    });
    manifest.artboards.forEach((artboard, index) => {
      if (artboard.pairWith !== undefined && (!ids.has(artboard.pairWith) || artboard.pairWith === artboard.id)) {
        ctx.addIssue({ code: "custom", path: ["artboards", index, "pairWith"], message: `pairWith must name another artboard, not ${artboard.pairWith}` });
      }
    });
  });
export type Manifest = z.infer<typeof manifestSchema>;

export const rectSchema = z.object({
  x: z.number(),
  y: z.number(),
  width: z.number(),
  height: z.number(),
});
export type Rect = z.infer<typeof rectSchema>;

/** Where a comment points. Found again by `dcId`, then `path`, then the remembered position. */
export const anchorSchema = z.object({
  artboardId: slugSchema,
  /** The element's `data-dc-id`, when the agent gave it one. */
  dcId: z.string().max(120).optional(),
  /** A CSS selector from the body, e.g. `body > main:nth-of-type(1) > button:nth-of-type(2)`. */
  path: z.string().max(2000),
  tag: z.string().max(40),
  /** The start of the element's text. */
  text: z.string().max(200),
  /** The start of the element's HTML. */
  html: z.string().max(1200),
  /** The element's box in the page when the comment was written. */
  rect: rectSchema,
});
export type Anchor = z.infer<typeof anchorSchema>;

const PX = "-?\\d+(?:\\.\\d+)?px";

/**
 * The inline style a move writes: `translate` for elements in the page's flow, `left` and `top`
 * for positioned ones. An empty string removes the property.
 */
export const moveStyleSchema = z
  .object({
    translate: z.string().regex(new RegExp(`^(?:|${PX} ${PX})$`)),
    left: z.string().regex(new RegExp(`^(?:|${PX})$`)),
    top: z.string().regex(new RegExp(`^(?:|${PX})$`)),
  })
  .partial()
  .refine((style) => Object.keys(style).length > 0, "Nothing to change");
export type MoveStyle = z.infer<typeof moveStyleSchema>;

/**
 * One text node in a page, found the way the browser built it: the nearest element with a
 * data-dc-id (or <body>), then element children by position, then the text node by position
 * among that element's text nodes.
 */
export const textTargetSchema = z.object({
  dcId: z.string().min(1).max(120).optional(),
  path: z.array(z.number().int().min(0).max(100_000)).max(64),
  index: z.number().int().min(0).max(100_000),
});
export type TextTarget = z.infer<typeof textTargetSchema>;

/** Text an edit may write; a page's text node is rarely longer. */
export const editTextSchema = z.string().max(20_000);

export const commentStatusSchema = z.enum(["pending", "sent", "resolved"]);
export type CommentStatus = z.infer<typeof commentStatusSchema>;

export const commentSchema = z.object({
  id: z.string().regex(/^c-[a-z0-9]{4,32}$/),
  /** Shown on the pin; never reused within a design. */
  number: z.number().int().min(1),
  body: z.string().min(1).max(4000),
  anchor: anchorSchema,
  status: commentStatusSchema,
  createdAt: z.number(),
  sentAt: z.number().optional(),
  resolvedAt: z.number().optional(),
  /** What the agent says it changed. */
  resolution: z.string().max(2000).optional(),
});
export type Comment = z.infer<typeof commentSchema>;

export const commentsFileSchema = z.object({
  version: z.literal(1),
  nextNumber: z.number().int().min(1),
  comments: z.array(commentSchema),
});
export type CommentsFile = z.infer<typeof commentsFileSchema>;

export const EMPTY_COMMENTS: CommentsFile = { version: 1, nextNumber: 1, comments: [] };

export const canvasFileSchema = z.looseObject({
  version: z.literal(1),
  /** The agent that created each design, so the home screen can return to its chat. */
  agents: z.record(z.string(), z.string()).optional(),
});

/** Open comments are the ones the agent still has to act on. */
export function isOpen(comment: Comment): boolean {
  return comment.status !== "resolved";
}
