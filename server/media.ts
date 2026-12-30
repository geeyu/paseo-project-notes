import { createHash } from "node:crypto";
import { t } from "../shared/text";
import { mkdir, readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { imageSize as probeImageSize } from "image-size";
import { atomicWriteFile } from "./atomic-io";
import { isSameOrInside, isSensitivePath, isSensitiveRealPath } from "./sensitive-path";
import { paseoHome } from "./store";
import {
  MEDIA_CONTENT_TYPE, MEDIA_DIR, MEDIA_MAX_BYTES, MEDIA_MIME_EXTENSION, parseMediaRef, type MediaExtension,
} from "../shared/media";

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

export interface SaveMediaFromPathOptions {
  /** Optional allowlist of directories; when set, the resolved real file must reside within one of them. */
  allowedRoots?: readonly string[];
  env?: Record<string, string | undefined>;
}

function expandUserPath(raw: string): string {
  if (raw === "~") return homedir();
  if (raw.startsWith("~/")) return path.join(homedir(), raw.slice(2));
  return raw;
}

function isInsideRoot(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/** Same store as a pasted image, read from the path the native picker returned. */
export async function saveMediaFromPath(
  storageRoot: string,
  file: string,
  options: SaveMediaFromPathOptions = {},
): Promise<string> {
  if (!file || file.includes("\0")) throw new Error(t("media.notFile", { ref: file }));
  const expanded = expandUserPath(file);
  const resolvedInput = path.resolve(expanded);
  const paseoDirs = [path.resolve(path.join(homedir(), ".paseo")), path.resolve(paseoHome(options.env))];
  if (isSensitivePath(resolvedInput, options.env) || paseoDirs.some(dir => isSameOrInside(dir, resolvedInput))) {
    throw new Error(t("serverFiles.sensitive", { name: path.basename(file) || file }));
  }
  const extension = path.extname(resolvedInput).slice(1).toLowerCase();
  const mime = (Object.entries(MEDIA_MIME_EXTENSION).find(([, value]) => value === extension) ?? [])[0];
  if (!mime) throw new Error(t("media.unsupportedType", { mime: extension }));
  const real = await realpath(resolvedInput).catch(() => null);
  if (!real) throw new Error(t("media.notFile", { ref: file }));
  const paseoDirsReal = await Promise.all(paseoDirs.map(dir => realpath(dir).catch(() => dir)));
  if (
    await isSensitiveRealPath(real, options.env) ||
    paseoDirs.some(dir => isSameOrInside(dir, real)) ||
    paseoDirsReal.some(dir => isSameOrInside(dir, real))
  ) {
    throw new Error(t("serverFiles.sensitive", { name: path.basename(file) || file }));
  }
  if (options.allowedRoots !== undefined) {
    const allowedReal = await Promise.all(
      options.allowedRoots.map(root => realpath(path.resolve(expandUserPath(root))).catch(() => path.resolve(expandUserPath(root)))),
    );
    if (!allowedReal.some(root => isInsideRoot(root, real))) {
      throw new Error(t("serverFiles.outsideAllowedRoots", { name: path.basename(file) || file }));
    }
  }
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
