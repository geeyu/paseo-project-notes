import { hasFileHashLineSuffix, stripFileLineSuffix } from "./authority-refs";

export { hasFileHashLineSuffix, stripFileLineSuffix };

/** A file link parsed from a Markdown note body. */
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
