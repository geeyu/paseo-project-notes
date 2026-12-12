import { z } from "zod";

/**
 * Inline images for note bodies. A body stays plain text: an image is a markdown reference to a file under
 * `boards/media/`, so the board, its history snapshots and the CLI all keep reading and diffing plain strings.
 */
export const MEDIA_DIR = "media";
/** Largest image accepted, in decoded bytes. */
export const MEDIA_MAX_BYTES = 5 * 1024 * 1024;
/** Most refs one body read resolves; a body over this keeps the rest as links. */
export const MEDIA_REFS_PER_REQUEST = 24;

export const MEDIA_EXTENSIONS = ["png", "jpg", "gif", "webp"] as const;
export type MediaExtension = (typeof MEDIA_EXTENSIONS)[number];

/** Accepted upload types and the extension each is stored under. SVG is left out: it can run script. */
export const MEDIA_MIME_EXTENSION: Readonly<Record<string, MediaExtension>> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
};

export const MEDIA_CONTENT_TYPE: Readonly<Record<MediaExtension, string>> = {
  png: "image/png",
  jpg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
};

const HASH = "[a-f0-9]{64}";
/** `media/<sha256>.<ext>` as written in a body. Anchored: a ref is the whole string, never a path prefix. */
const refPattern = new RegExp(`^${MEDIA_DIR}/(${HASH})\\.(png|jpg|gif|webp)$`);
/** Every markdown image reference in a body, with optional alt text. */
const inlinePattern = new RegExp(`!\\[([^\\]\\n]*)\\]\\((${MEDIA_DIR}/${HASH}\\.(?:png|jpg|gif|webp))\\)`, "g");

export const mediaRefSchema = z.string().max(80).regex(refPattern, { error: () => "Unsupported media reference" });

export interface MediaRef { hash: string; extension: MediaExtension }

/** Parses `media/<hash>.<ext>`; null for anything else (absolute paths, `..`, other extensions). */
export function parseMediaRef(ref: string): MediaRef | null {
  const match = refPattern.exec(ref);
  return match ? { hash: match[1]!, extension: match[2] as MediaExtension } : null;
}

export function mediaRef(hash: string, extension: MediaExtension): string {
  return `${MEDIA_DIR}/${hash}.${extension}`;
}

export type BodySegment = { kind: "text"; text: string } | { kind: "image"; ref: string; alt: string };

/** Splits a body into text and image segments. References that fail the strict shape stay text. */
export function splitBody(body: string): BodySegment[] {
  const segments: BodySegment[] = [];
  let last = 0;
  inlinePattern.lastIndex = 0;
  for (let match = inlinePattern.exec(body); match; match = inlinePattern.exec(body)) {
    if (match.index > last) segments.push({ kind: "text", text: body.slice(last, match.index) });
    segments.push({ kind: "image", ref: match[2]!, alt: match[1]!.trim() });
    last = match.index + match[0].length;
  }
  if (last < body.length) segments.push({ kind: "text", text: body.slice(last) });
  return segments;
}

/** Media references in a body, in order, deduplicated. */
export function bodyMediaRefs(body: string): string[] {
  const refs = new Set<string>();
  for (const segment of splitBody(body)) if (segment.kind === "image") refs.add(segment.ref);
  return [...refs];
}

/** The body without this picture; only that reference goes, every other run of text stays byte-for-byte. */
export function removeMediaRef(body: string, ref: string): string {
  const escaped = ref.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return body.replace(new RegExp(`!\\[[^\\]\\n]*\\]\\(${escaped}\\)`, "g"), "").replace(/\n{3,}/g, "\n\n").trimEnd();
}

/** Base64 payload for an accepted image type, capped so a 5 MiB image fits after encoding. */
const base64Schema = z.string().max(Math.ceil((MEDIA_MAX_BYTES * 4) / 3) + 16);

export const mediaUploadInputSchema = z.object({
  mime: z.string().min(1).max(64),
  data: base64Schema,
});
export type MediaUploadInput = z.infer<typeof mediaUploadInputSchema>;

/** Pixel size of an encoded image, so a client can reserve the right aspect ratio before the data arrives. */
export function imageSize(bytes: Uint8Array): { width: number; height: number } | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length >= 24 && sniffMedia(bytes, "png")) return { width: view.getUint32(16), height: view.getUint32(20) };
  if (bytes.length >= 10 && sniffMedia(bytes, "gif")) return { width: view.getUint16(6, true), height: view.getUint16(8, true) };
  if (bytes.length >= 4 && sniffMedia(bytes, "jpg")) {
    let offset = 2;
    while (offset + 4 <= bytes.length) {
      if (bytes[offset] !== 0xff) { offset++; continue; }
      const marker = bytes[offset + 1]!;
      if (marker === 0xd8 || marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { offset += 2; continue; }
      const length = view.getUint16(offset + 2);
      // SOF0..SOF15, excluding DHT (0xC4), JPG (0xC8) and DAC (0xCC).
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        if (offset + 9 > bytes.length) return null;
        return { width: view.getUint16(offset + 7), height: view.getUint16(offset + 5) };
      }
      offset += 2 + length;
    }
    return null;
  }
  if (bytes.length >= 30 && sniffMedia(bytes, "webp")) {
    const chunk = String.fromCharCode(bytes[12]!, bytes[13]!, bytes[14]!, bytes[15]!);
    if (chunk === "VP8X") return { width: 1 + (bytes[24]! | (bytes[25]! << 8) | (bytes[26]! << 16)), height: 1 + (bytes[27]! | (bytes[28]! << 8) | (bytes[29]! << 16)) };
    if (chunk === "VP8 ") return { width: view.getUint16(26, true) & 0x3fff, height: view.getUint16(28, true) & 0x3fff };
    if (chunk === "VP8L") {
      const bits = bytes[21]! | (bytes[22]! << 8) | (bytes[23]! << 16) | (bytes[24]! << 24);
      return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
    }
  }
  return null;
}

/** Checks the leading bytes actually match the declared type, so a renamed file cannot smuggle another format in. */
export function sniffMedia(bytes: Uint8Array, extension: MediaExtension): boolean {
  const at = (offset: number, expected: number[]) => expected.every((value, index) => bytes[offset + index] === value);
  switch (extension) {
    case "png": return at(0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    case "jpg": return at(0, [0xff, 0xd8, 0xff]);
    case "gif": return at(0, [0x47, 0x49, 0x46, 0x38]);
    case "webp": return at(0, [0x52, 0x49, 0x46, 0x46]) && at(8, [0x57, 0x45, 0x42, 0x50]);
  }
}
