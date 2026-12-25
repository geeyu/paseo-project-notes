import { createHash } from "node:crypto";
import { t } from "../shared/text";
import { mkdir, readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { imageSize as probeImageSize } from "image-size";
import { atomicWriteFile } from "./atomic-io";
import { paseoHome } from "./store";
import {
  MEDIA_CONTENT_TYPE, MEDIA_DIR, MEDIA_MAX_BYTES, MEDIA_MIME_EXTENSION, parseMediaRef, type MediaExtension,
} from "../shared/media";

const SENSITIVE_SYSTEM_ROOTS = ["/etc", "/private/etc", "/proc", "/sys", "/dev"];
const SENSITIVE_DIR_SEGMENTS = new Set([".ssh", ".aws", ".gnupg"]);
const SENSITIVE_PASEO_FILES = new Set(["config.json", "daemon-keypair.json", "cli-password"]);

function isSameOrInside(parent: string, target: string): boolean {
  const rel = path.relative(parent, target);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/** Blocks reads of sensitive system/credential paths even when disguised via symlinks or image extensions. */
function isSensitiveMediaPath(candidate: string): boolean {
  const expanded = candidate === "~"
    ? homedir()
    : candidate.startsWith("~/")
      ? path.join(homedir(), candidate.slice(2))
      : candidate;
  const resolved = path.resolve(expanded);
  const normalized = resolved.replace(/\\/g, "/");
  const lowerNormalized = normalized.toLowerCase();
  const base = path.basename(resolved).toLowerCase();

  if (base === ".env" || base.startsWith(".env.") || base === "daemon-keypair.json") return true;

  for (const root of SENSITIVE_SYSTEM_ROOTS) {
    if (isSameOrInside(root, resolved)) return true;
  }

  const home = path.resolve(homedir());
  for (const dir of SENSITIVE_DIR_SEGMENTS) {
    if (isSameOrInside(path.join(home, dir), resolved)) return true;
  }
  const segments = lowerNormalized.split("/").filter(Boolean);
  if (segments.some(segment => SENSITIVE_DIR_SEGMENTS.has(segment))) return true;

  for (const dir of [paseoHome(), path.join(home, ".paseo")]) {
    if (isSameOrInside(dir, resolved) && SENSITIVE_PASEO_FILES.has(base)) return true;
  }
  const paseoIdx = segments.lastIndexOf(".paseo");
  if (paseoIdx >= 0 && paseoIdx === segments.length - 2 && SENSITIVE_PASEO_FILES.has(base)) return true;

  return false;
}

function probeMedia(bytes: Uint8Array): { width: number; height: number; type: MediaExtension } | null {
  try {
    const parsed = probeImageSize(bytes);
    const rawType = parsed.type === "jpeg" ? "jpg" : parsed.type;
    if (
      (rawType === "png" || rawType === "jpg" || rawType === "gif" || rawType === "webp") &&
      typeof parsed.width === "number" &&
      typeof parsed.height === "number" &&
      parsed.width > 0 &&
      parsed.height > 0
    ) {
      return { width: parsed.width, height: parsed.height, type: rawType };
    }
  } catch {
    // Unrecognized, truncated, or unsupported image bytes.
  }
  return null;
}

/** Pixel size of an encoded image, backed by `image-size` (no hand-rolled binary header parsing). */
export function imageSize(bytes: Uint8Array): { width: number; height: number } | null {
  const probed = probeMedia(bytes);
  return probed ? { width: probed.width, height: probed.height } : null;
}

/** Checks the file header actually matches the declared type, so a renamed file cannot smuggle another format in. */
export function sniffMedia(bytes: Uint8Array, extension: MediaExtension): boolean {
  return probeMedia(bytes)?.type === extension;
}

/** Media lives beside the boards, so one backup or one directory move carries notes and their images together. */
export function mediaRoot(storageRoot: string): string {
  return path.join(storageRoot, MEDIA_DIR);
}

function writeAtomic(file: string, bytes: Uint8Array): Promise<void> {
  return atomicWriteFile(file, bytes, { fsync: true, mode: 0o600, ensureDir: false });
}

/**
 * Writes a pasted image under `media/<sha256>.<ext>` and returns its reference. The hash makes the write idempotent,
 * so pasting the same screenshot twice costs one file, and a body reference stays valid after the note is edited.
 */
export async function saveMedia(storageRoot: string, mime: string, base64: string): Promise<string> {
  const extension = MEDIA_MIME_EXTENSION[mime.trim().toLowerCase()];
  if (!extension) throw new Error(t("media.unsupportedType", { mime }));
  const bytes = Buffer.from(base64, "base64");
  if (bytes.length === 0) throw new Error(t("media.empty"));
  if (bytes.length > MEDIA_MAX_BYTES) throw new Error(t("media.tooLarge"));
  if (!sniffMedia(bytes, extension)) throw new Error(t("media.notImage", { mime }));
  const directory = mediaRoot(storageRoot);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const hash = createHash("sha256").update(bytes).digest("hex");
  const ref = `${MEDIA_DIR}/${hash}.${extension}`;
  const file = path.join(directory, `${hash}.${extension}`);
  try {
    await stat(file);
  } catch {
    await writeAtomic(file, bytes);
  }
  return ref;
}

/** Same store as a pasted image, read from the path the native picker returned. */
export async function saveMediaFromPath(storageRoot: string, file: string): Promise<string> {
  if (!file || file.includes("\0")) throw new Error(t("media.notFile", { ref: file }));
  if (isSensitiveMediaPath(file)) throw new Error(`不允许读取敏感路径：${file}`); // i18n-ignore
  const extension = path.extname(file).slice(1).toLowerCase();
  const mime = (Object.entries(MEDIA_MIME_EXTENSION).find(([, value]) => value === extension) ?? [])[0];
  if (!mime) throw new Error(t("media.unsupportedType", { mime: extension }));
  const real = await realpath(file).catch(() => null);
  if (!real) throw new Error(t("media.notFile", { ref: file }));
  if (isSensitiveMediaPath(real)) throw new Error(`不允许读取敏感路径：${file}`); // i18n-ignore
  const info = await stat(real).catch(() => null);
  if (!info?.isFile()) throw new Error(t("media.notFile", { ref: file }));
  if (info.size > MEDIA_MAX_BYTES) throw new Error(t("media.tooLarge"));
  const bytes = await readFile(real);
  return saveMedia(storageRoot, mime, bytes.toString("base64"));
}

/** Reads one reference back as a data URL shape. The ref is parsed strictly, so it can never point outside media/. */
export interface MediaImage { ref: string; dataUrl: string; width: number; height: number }

export async function readMedia(storageRoot: string, ref: string): Promise<MediaImage> {
  const parsed = parseMediaRef(ref);
  if (!parsed) throw new Error(t("media.badRef", { ref }));
  const file = path.join(mediaRoot(storageRoot), `${parsed.hash}.${parsed.extension}`);
  const info = await stat(file);
  if (!info.isFile()) throw new Error(t("media.notFile", { ref }));
  if (info.size > MEDIA_MAX_BYTES) throw new Error(t("media.tooLarge"));
  const bytes = await readFile(file);
  const size = imageSize(bytes) ?? { width: 0, height: 0 };
  return { ref, dataUrl: `data:${MEDIA_CONTENT_TYPE[parsed.extension]};base64,${bytes.toString("base64")}`, ...size };
}

/** Resolves refs one by one, skipping the ones that vanished (a hand-edited body, a deleted file). */
export async function readMediaList(storageRoot: string, refs: string[]): Promise<MediaImage[]> {
  const images: MediaImage[] = [];
  for (const ref of [...new Set(refs)]) {
    try {
      images.push(await readMedia(storageRoot, ref));
    } catch {
      // A missing image renders as its alt text on the client.
    }
  }
  return images;
}

export type { MediaExtension };
