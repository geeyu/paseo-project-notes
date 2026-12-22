import { t } from "../shared/text";
import { open, readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { isBinaryFileSync } from "isbinaryfile";
import mime from "mime";
import { basename, FILE_IMAGE_MAX_BYTES, FILE_TEXT_PREVIEW_BYTES, type FilePreview } from "../shared/files";
import { LEGACY_PLUGIN_ID, paseoHome, PLUGIN_ID } from "./store";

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

function absolute(raw: string): string {
  if (raw.startsWith("~/")) return path.join(homedir(), raw.slice(2));
  // file:///Users/a reached here as /Users/a; Windows file URLs as C:/...
  return path.resolve(raw);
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
  /** Extra allowed roots (bound project/workspace directories); plugin-data is always allowed. */
  allowedRoots?: readonly string[];
  /** Exact files a saved note links to, already resolved or raw absolute paths. */
  explicitPaths?: Iterable<string>;
  env?: Record<string, string | undefined>;
}

const SENSITIVE_SEGMENTS: Record<string, true> = { ".ssh": true, ".aws": true, ".gnupg": true, ".kube": true };
const SENSITIVE_NAMES: Record<string, true> = { ".netrc": true, id_rsa: true, id_dsa: true, id_ecdsa: true, id_ed25519: true, authorized_keys: true };
const SENSITIVE_SUFFIXES = [".pem", ".key", ".p12", ".pfx"];
const DENIED_SYSTEM_DIRS = [
  "/etc", "/private/etc",
  "/root", "/private/root",
  "/proc", "/private/proc",
  "/sys", "/private/sys",
  "/dev", "/private/dev",
  "/var/run", "/private/var/run",
];

/** Credential files and system directories a file preview must never read, even when linked from a note. */
function isSensitivePath(file: string, env?: Record<string, string | undefined>): boolean {
  const resolved = path.resolve(file);
  const lowerBase = path.basename(resolved).toLowerCase();
  if (lowerBase === ".env" || lowerBase.startsWith(".env.")) return true;
  if (SENSITIVE_NAMES[lowerBase] === true) return true;
  if (SENSITIVE_SUFFIXES.some(suffix => lowerBase.endsWith(suffix))) return true;
  if (resolved.split(path.sep).some(segment => SENSITIVE_SEGMENTS[segment.toLowerCase()] === true)) return true;
  if (DENIED_SYSTEM_DIRS.some(dir => resolved === dir || resolved.startsWith(`${dir}${path.sep}`))) return true;
  const paseoConfigs = [
    path.resolve(path.join(homedir(), ".paseo", "config.json")),
    path.resolve(path.join(paseoHome(env), "config.json")),
  ];
  return paseoConfigs.includes(resolved);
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
  const file = absolute(raw);
  if (isSensitivePath(file, options.env)) throw new Error(`拒绝读取敏感文件：${basename(file)}`); // i18n-ignore
  const real = await realpath(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") throw new Error(t("serverFiles.missing"));
    throw error;
  });
  if (isSensitivePath(real, options.env)) throw new Error(`拒绝读取敏感文件：${basename(file)}`); // i18n-ignore
  const paseoConfigReals = await Promise.all(
    [path.join(homedir(), ".paseo", "config.json"), path.join(paseoHome(options.env), "config.json")]
      .map(candidate => realpath(candidate).catch(() => path.resolve(candidate))),
  );
  if (paseoConfigReals.includes(real)) throw new Error(`拒绝读取敏感文件：${basename(file)}`); // i18n-ignore
  const rootCandidates = [
    path.join(paseoHome(options.env), "plugin-data", PLUGIN_ID),
    path.join(paseoHome(options.env), "plugin-data", LEGACY_PLUGIN_ID),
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
    throw new Error(`文件路径不在允许范围内：${basename(file)}`); // i18n-ignore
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
