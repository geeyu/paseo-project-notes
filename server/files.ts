import { t } from "../shared/text";
import { open, readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { isBinaryFileSync } from "isbinaryfile";
import mime from "mime";
import { basename, FILE_IMAGE_MAX_BYTES, FILE_TEXT_PREVIEW_BYTES, hasFileHashLineSuffix, stripFileLineSuffix, type FilePreview } from "../shared/files";
import { isSameOrInside, isSensitivePath, isSensitiveRealPath } from "./sensitive-path";
import { pluginDataRoot } from "./store";

export { isSameOrInside, isSensitivePath, isSensitiveRealPath };

/**
 * Overrides for developer dotfiles and code extensions that IANA/`mime` either lacks or maps to a non-text
 * media type (notably `.ts` → `video/mp2t` and `.rs` → `application/rls-services+xml`). Everything else delegates to `mime`.
 */
const CODE_MIME_OVERRIDES: Record<string, string> = {
  ".ts": "text/typescript", ".tsx": "text/typescript",
  ".mdx": "text/markdown", ".jsonc": "application/json", ".jsonl": "application/x-ndjson",
  ".ini": "text/plain", ".conf": "text/plain", ".vue": "text/plain", ".svelte": "text/plain",
  ".py": "text/x-python", ".rb": "text/x-ruby", ".go": "text/x-go", ".rs": "text/x-rust",
  ".kt": "text/x-kotlin", ".swift": "text/x-swift", ".cs": "text/x-csharp", ".php": "text/x-php",
  ".sql": "text/x-sql", ".sh": "text/x-shellscript", ".zsh": "text/x-shellscript",
  ".bash": "text/x-shellscript", ".fish": "text/x-shellscript", ".ps1": "text/x-powershell",
  ".diff": "text/x-diff", ".patch": "text/x-diff", ".gitignore": "text/plain", ".dockerfile": "text/plain",
};
const IMAGE: Record<string, true> = {
  "image/png": true, "image/jpeg": true, "image/gif": true, "image/webp": true,
  "image/avif": true, "image/bmp": true, "image/x-icon": true, "image/vnd.microsoft.icon": true,
};
const TEXTUAL = /^(text\/|application\/(json|yaml|toml|xml|x-ndjson|x-www-form-urlencoded)$)/;

function isAbsoluteInput(raw: string): boolean {
  return raw === "~" || raw.startsWith("~/") || path.isAbsolute(raw) || /^[A-Za-z]:[\\/]|^\\\\/.test(raw);
}

function absolute(raw: string): string {
  if (raw === "~") return homedir();
  if (raw.startsWith("~/")) return path.join(homedir(), raw.slice(2));
  // file:///Users/a reached here as /Users/a; Windows file URLs as C:/...
  return path.resolve(raw);
}

function isOutsideRelative(rel: string): boolean {
  return rel === "" || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
}

function resolvePreviewTarget(
  candidateRaw: string,
  options: FilePreviewOptions,
): { file: string; resolvedBaseDir: string | null } {
  const isRelative = !isAbsoluteInput(candidateRaw);
  if (isRelative) {
    if (options.baseDir) {
      const resolvedBaseDir = path.resolve(options.baseDir);
      const file = path.resolve(resolvedBaseDir, candidateRaw);
      const relFromBase = path.relative(resolvedBaseDir, file);
      if (isOutsideRelative(relFromBase)) {
        throw new Error(t("serverFiles.outsideAllowedRoots", { name: basename(candidateRaw) }));
      }
      return { file, resolvedBaseDir };
    }
    // Never resolve unanchored relative paths against daemon `process.cwd()`.
    const virtualBase = path.resolve(path.sep, "__paseo_relative_guard__");
    const virtualTarget = path.resolve(virtualBase, candidateRaw);
    const virtualRel = path.relative(virtualBase, virtualTarget);
    if (isOutsideRelative(virtualRel)) {
      throw new Error(t("serverFiles.outsideAllowedRoots", { name: basename(candidateRaw) }));
    }
    if (isSensitivePath(virtualTarget, options.env)) {
      throw new Error(t("serverFiles.sensitive", { name: basename(candidateRaw) }));
    }
    throw new Error(t("serverFiles.missing"));
  }
  return { file: absolute(candidateRaw), resolvedBaseDir: null };
}

function mimeOf(file: string): string {
  const lower = file.toLowerCase();
  const base = path.basename(lower);
  const ext = path.extname(lower);
  // Dotfiles carry the type in their whole name (.gitignore), not in an extension.
  return CODE_MIME_OVERRIDES[ext] ?? CODE_MIME_OVERRIDES[base] ?? (mime.getType(lower) ?? "application/octet-stream");
}

function looksBinary(sample: Buffer): boolean {
  return sample.length > 0 && isBinaryFileSync(sample, sample.length);
}

export interface FilePreviewOptions {
  /** Base directory for resolving relative paths; relative paths are strictly confined inside `baseDir`. */
  baseDir?: string;
  /** Extra allowed roots (bound project/workspace directories); plugin-data is always allowed. */
  allowedRoots?: readonly string[];
  /** Exact files a saved note links to, already resolved or raw absolute paths. */
  explicitPaths?: Iterable<string>;
  env?: Record<string, string | undefined>;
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
export async function readFilePreview(raw: string, options: FilePreviewOptions = {}): Promise<FilePreview> {
  const literalRaw = raw.trim();
  const strippedRaw = stripFileLineSuffix(literalRaw);
  let targetRaw = strippedRaw;
  if (literalRaw !== strippedRaw && !hasFileHashLineSuffix(literalRaw)) {
    try {
      const literalTarget = resolvePreviewTarget(literalRaw, options);
      if (!isSensitivePath(literalTarget.file, options.env)) {
        const literalInfo = await stat(literalTarget.file).catch(() => null);
        if (literalInfo?.isFile()) {
          targetRaw = literalRaw;
        }
      }
    } catch {
      // Literal path is invalid, traversing, or unanchored; fall back to stripped path checks.
    }
  }
  const { file, resolvedBaseDir } = resolvePreviewTarget(targetRaw, options);
  if (isSensitivePath(file, options.env)) throw new Error(t("serverFiles.sensitive", { name: basename(file) }));
  const real = await realpath(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") throw new Error(t("serverFiles.missing"));
    throw error;
  });
  if (await isSensitiveRealPath(real, options.env)) throw new Error(t("serverFiles.sensitive", { name: basename(file) }));
  if (resolvedBaseDir) {
    const realBaseDir = await realpath(resolvedBaseDir).catch(() => resolvedBaseDir);
    const realRel = path.relative(realBaseDir, real);
    if (isOutsideRelative(realRel)) {
      throw new Error(t("serverFiles.outsideAllowedRoots", { name: basename(file) }));
    }
  }
  const rootCandidates = [
    pluginDataRoot(options.env),
    ...(resolvedBaseDir ? [resolvedBaseDir] : []),
    ...(options.allowedRoots ?? []),
  ];
  const roots = await Promise.all(rootCandidates.map(async root => realpath(root).catch(() => path.resolve(root))));
  const explicit = new Set<string>();
  for (const candidate of options.explicitPaths ?? []) {
    const resolved = path.resolve(absolute(candidate));
    explicit.add(resolved);
    explicit.add(await realpath(resolved).catch(() => resolved));
  }
  if (!roots.some(root => real === root || real.startsWith(`${root}${path.sep}`)) && !explicit.has(real) && !explicit.has(file)) {
    throw new Error(t("serverFiles.outsideAllowedRoots", { name: basename(file) }));
  }
  const meta = await fileMeta(file);
  if (!meta) throw new Error(t("serverFiles.missing"));
  const base = { name: meta.name, path: meta.path, size: meta.size, mime: meta.mime };
  if (IMAGE[meta.mime]) {
    if (meta.size > FILE_IMAGE_MAX_BYTES) throw new Error(t("serverFiles.imageTooLarge"));
    return { kind: "image", ...base, dataUrl: `data:${meta.mime};base64,${(await readFile(real)).toString("base64")}` };
  }
  if (TEXTUAL.test(meta.mime)) {
    const handle = await open(real, "r");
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
