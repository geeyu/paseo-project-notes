import { basename, filePathFromLink } from "../shared/files";

const FILE_LINK = /!?\[([^\]\n]*)\]\(\s*(<[^>\n]+>|[^)\n]+?)\s*\)/g;

/**
 * Display form of a body: file links read as their file name (the file list below still opens them) and inline
 * Markdown markers collapse to plain text. Image references stay byte-for-byte for `NoteBody` to draw.
 */
export function readableBody(body: string): string {
  return body
    .replace(FILE_LINK, (match, label: string, target: string) => {
      if (match.startsWith("!")) return match;
      const path = filePathFromLink(target);
      return path ? (label.trim() || basename(path)) : match;
    })
    .replace(/^\s*```[^\n]*$/gm, "")
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    .replace(/^\s*>\s?/gm, "")
    .replace(/^\s*[-*+]\s+/gm, "• ")
    .replace(/\*\*([^*\n]+)\*\*/g, "$1")
    .replace(/__([^_\n]+)__/g, "$1")
    .replace(/`([^`\n]+)`/g, "$1");
}
