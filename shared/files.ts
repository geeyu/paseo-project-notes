import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { hasFileHashLineSuffix, stripFileLineSuffix } from "./authority-refs";

export { hasFileHashLineSuffix, stripFileLineSuffix };

/**
 * A file a note points at. Notes keep the reference in the body as an ordinary Markdown link
 * (`[规格.md](</Users/me/spec.md>)`), so the text stays portable and there is exactly one place to edit.
 */
export interface FileReference { label: string; path: string }

const MARKDOWN_LINK = /!?\[([^\]\n]*)\]\(\s*(<[^>\n]+>|[^)\n]+?)\s*\)/g;
const ABSOLUTE = /^(?:\/|~\/|[A-Za-z]:[\\/]|\\\\)/;

/** `file://` URLs and absolute paths; everything else (http, media refs, note links) is not a file reference. */
export function filePathFromLink(target: string): string | null {
  let value = target.trim();
  if (value.startsWith("<") && value.endsWith(">")) value = value.slice(1, -1).trim();
  if (!value) return null;
  if (/^file:\/\//i.test(value)) {
    try { value = decodeURIComponent(value.replace(/^file:\/\/(localhost)?/i, "")); } catch { return null; }
    // file:///Users/a -> /Users/a; file://C:/a -> C:/a
    if (!ABSOLUTE.test(value)) value = "/" + value;
  }
  return ABSOLUTE.test(value) ? value : null;
}

/** Every file link in a note body, in order, one entry per distinct path. */
export function fileReferences(body: string): FileReference[] {
  const seen = new Set<string>(), files: FileReference[] = [];
  for (const match of body.matchAll(MARKDOWN_LINK)) {
    const path = filePathFromLink(match[2] ?? "");
    if (!path || seen.has(path)) continue;
    seen.add(path);
    files.push({ label: (match[1] ?? "").trim() || basename(path), path });
  }
  return files;
}

/** The Markdown link a paste inserts. `<...>` keeps spaces and parentheses inside the target. */
export function fileLinkMarkdown(name: string, path: string): string {
  const label = name.replace(/[[\]\n]/g, " ").trim() || basename(path);
  return `[${label}](<${path.replace(/>/g, "%3E")}>)`;
}

/** Pure basename helper without Node's `path` dependency. */

export function basename(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts.at(-1) ?? path;
}

export const fileTextSchema = z.object({
  kind: z.literal("text"),
  name: z.string(), path: z.string(), size: z.number().int().nonnegative(), mime: z.string(),
  text: z.string(), truncated: z.boolean(),
});
export const fileImageSchema = z.object({
  kind: z.literal("image"),
  name: z.string(), path: z.string(), size: z.number().int().nonnegative(), mime: z.string(),
  dataUrl: z.string(),
});
export const fileBinarySchema = z.object({
  kind: z.literal("binary"),
  name: z.string(), path: z.string(), size: z.number().int().nonnegative(), mime: z.string(),
});
export const filePreviewSchema = z.discriminatedUnion("kind", [fileTextSchema, fileImageSchema, fileBinarySchema]);
export type FilePreview = z.infer<typeof filePreviewSchema>;

/** Text previews stop well below the note body cap: the detail shows a read, not an editor. */
export const FILE_TEXT_PREVIEW_BYTES = 512 * 1024;
/** Images reach the client as data URLs; anything larger is not a note attachment. */
export const FILE_IMAGE_MAX_BYTES = 8 * 1024 * 1024;

export const readFileRpc = defineRpc({
  name: "project-notes.file.read",
  input: z.object({
    path: z.string().min(1).max(4096),
    projectId: z.string().optional(),
    poolId: z.string().optional(),
  }),
  output: filePreviewSchema,
});
