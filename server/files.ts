import { t } from "../shared/text";
import { open, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { basename, FILE_IMAGE_MAX_BYTES, FILE_TEXT_PREVIEW_BYTES, type FilePreview } from "../shared/files";

/** Extensions a person expects to read in the note, with the type a browser or an agent should assume. */
const MIME: Record<string, string> = {
  ".md": "text/markdown", ".markdown": "text/markdown", ".mdx": "text/markdown",
  ".txt": "text/plain", ".log": "text/plain", ".csv": "text/csv", ".tsv": "text/tab-separated-values",
  ".json": "application/json", ".jsonc": "application/json", ".jsonl": "application/x-ndjson",
  ".yaml": "application/yaml", ".yml": "application/yaml", ".toml": "application/toml", ".ini": "text/plain", ".conf": "text/plain",
  ".html": "text/html", ".htm": "text/html", ".css": "text/css", ".scss": "text/x-scss", ".xml": "application/xml", ".svg": "image/svg+xml",
  ".js": "text/javascript", ".mjs": "text/javascript", ".cjs": "text/javascript", ".jsx": "text/javascript",
  ".ts": "text/typescript", ".tsx": "text/typescript", ".vue": "text/plain", ".svelte": "text/plain",
  ".py": "text/x-python", ".rb": "text/x-ruby", ".go": "text/x-go", ".rs": "text/x-rust", ".java": "text/x-java",
  ".kt": "text/x-kotlin", ".swift": "text/x-swift", ".c": "text/x-c", ".h": "text/x-c", ".cpp": "text/x-c++",
  ".cs": "text/x-csharp", ".php": "text/x-php", ".sql": "text/x-sql", ".sh": "text/x-shellscript", ".zsh": "text/x-shellscript",
  ".bash": "text/x-shellscript", ".fish": "text/x-shellscript", ".ps1": "text/x-powershell",
  ".diff": "text/x-diff", ".patch": "text/x-diff", ".gitignore": "text/plain", ".dockerfile": "text/plain",
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp",
  ".avif": "image/avif", ".bmp": "image/bmp", ".ico": "image/x-icon",
  ".pdf": "application/pdf", ".zip": "application/zip", ".gz": "application/gzip", ".tar": "application/x-tar",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};
const IMAGE: Record<string, true> = { "image/png": true, "image/jpeg": true, "image/gif": true, "image/webp": true, "image/avif": true, "image/bmp": true, "image/x-icon": true };
const TEXTUAL = /^(text\/|application\/(json|yaml|toml|xml|x-ndjson|x-www-form-urlencoded)$)/;

function absolute(raw: string): string {
  if (raw.startsWith("~/")) return path.join(homedir(), raw.slice(2));
  // file:///Users/a reached here as /Users/a; Windows file URLs as C:/...
  return path.resolve(raw);
}

function mimeOf(file: string): string {
  const lower = file.toLowerCase();
  const base = path.basename(lower);
  // Dotfiles carry the type in their whole name (.gitignore), not in an extension.
  return MIME[path.extname(lower)] ?? MIME[base] ?? "application/octet-stream";
}

function looksBinary(sample: Buffer): boolean {
  return sample.subarray(0, 4096).includes(0);
}

/** Metadata for a file a note points at, or null when it is gone or not a regular file. */
export async function fileMeta(raw: string): Promise<{ path: string; name: string; mime: string; size: number } | null> {
  const file = absolute(raw);
  try {
    const info = await stat(file);
    if (!info.isFile()) return null;
    return { path: file, name: basename(file), mime: mimeOf(file), size: info.size };
  } catch { return null; }
}

/**
 * A file the note links to, read for the detail view. Text and Markdown come back as text, pictures as a data URL,
 * everything else as metadata only. Reads are bounded: a note can never pull a multi-gigabyte file into the app.
 */
export async function readFilePreview(raw: string): Promise<FilePreview> {
  const file = absolute(raw);
  const meta = await fileMeta(file);
  if (!meta) throw new Error(t("serverFiles.missing"));
  const base = { name: meta.name, path: meta.path, size: meta.size, mime: meta.mime };
  if (IMAGE[meta.mime]) {
    if (meta.size > FILE_IMAGE_MAX_BYTES) throw new Error(t("serverFiles.imageTooLarge"));
    return { kind: "image", ...base, dataUrl: `data:${meta.mime};base64,${(await readFile(file)).toString("base64")}` };
  }
  if (TEXTUAL.test(meta.mime)) {
    const handle = await open(file, "r");
    try {
      const buffer = Buffer.alloc(Math.min(meta.size, FILE_TEXT_PREVIEW_BYTES));
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      const sample = buffer.subarray(0, bytesRead);
      if (looksBinary(sample)) return { kind: "binary", ...base };
      return { kind: "text", ...base, text: sample.toString("utf8"), truncated: meta.size > bytesRead };
    } finally { await handle.close(); }
  }
  return { kind: "binary", ...base };
}
