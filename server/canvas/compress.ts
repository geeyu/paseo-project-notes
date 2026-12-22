import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { imageSize as probeImageSize } from "image-size";
import { atomicWriteFile } from "../atomic-io";

const execFileAsync = promisify(execFile);

/** A reference image is compressed below this, so a screenshot stays light in the design repository. */
export const MAX_REFERENCE_BYTES = 500 * 1024;
/** Past this even the smallest encoding is refused, since the canvas would be loading a huge data URI. */
const HARD_MAX_BYTES = 2 * 1024 * 1024;
const MAX_WIDTH = 2048;
const MIN_WIDTH = 160;
/** Tried in order at each width; the first one small enough wins. */
const QUALITIES = [82, 70, 58, 46, 34] as const;

export interface CompressedImage {
  /** The WebP file that was written, at the path the caller gave. */
  file: string;
  bytes: number;
  quality: number;
  width: number;
  height: number;
}

interface ImageSize {
  width: number;
  height: number;
}

type SharpFn = (typeof import("sharp"))["default"];
let cachedSharp: Promise<SharpFn> | null = null;

/**
 * Loads `sharp` from `node_modules` at runtime without letting CJS bundlers inline `sharp/dist/sharp.mjs`
 * (which calls `createRequire(import.meta.url)` and fails when bundled to CJS by the Paseo host).
 */
function loadSharp(): Promise<SharpFn> {
  return (cachedSharp ??= (async () => {
    const pkg = "sharp";
    if (typeof require === "function") {
      const mod = require(pkg) as { default?: SharpFn } | SharpFn;
      return typeof mod === "function" ? mod : mod.default!;
    }
    const mod = (await import(pkg)) as { default?: SharpFn };
    return mod.default!;
  })());
}

export function dimensionsFromBytes(bytes: Uint8Array): ImageSize | null {
  try {
    const parsed = probeImageSize(bytes);
    if (typeof parsed.width === "number" && typeof parsed.height === "number" && parsed.width > 0 && parsed.height > 0) {
      return { width: parsed.width, height: parsed.height };
    }
  } catch {
    // Unknown or truncated image bytes; caller falls back or reports unreadable.
  }
  return null;
}

/** macOS-only HEIC decode fallback when prebuilt libvips does not include libheif. */
async function decodeViaSips(input: string): Promise<Buffer | null> {
  if (process.platform !== "darwin") return null;
  const dir = await mkdtemp(path.join(tmpdir(), "pn-heic-"));
  const pngPath = path.join(dir, "decoded.png");
  try {
    await execFileAsync("sips", ["-s", "format", "png", input, "--out", pngPath]);
    return await readFile(pngPath);
  } catch {
    return null;
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * Compresses `input` (PNG, JPEG, WebP, GIF, AVIF, or macOS HEIC) to the WebP at `output` in memory via `sharp`
 * (libvips), at most 2048 px wide and normally under 500 KB: quality steps down first, then width halves.
 */
export async function compressToWebp(input: string, output: string): Promise<CompressedImage> {
  const sharp = await loadSharp();
  let sourceBytes: Buffer = await readFile(input);

  let sourceWidth = 0;
  try {
    const meta = await sharp(sourceBytes).rotate().metadata();
    sourceWidth = meta.width ?? 0;
  } catch {
    const converted = await decodeViaSips(input);
    if (converted) {
      sourceBytes = converted;
      const meta = await sharp(sourceBytes).metadata().catch(() => null);
      sourceWidth = meta?.width ?? 0;
    }
  }
  if (!sourceWidth) {
    sourceWidth = dimensionsFromBytes(sourceBytes)?.width ?? 0;
  }
  if (!sourceWidth) {
    throw new Error(`Could not read the size of ${input}; is it a PNG, JPEG, WebP or HEIC image?`);
  }

  type Candidate = { data: Buffer; quality: number; width: number; height: number };
  let best: Candidate | null = null;

  const startWidth = Math.min(sourceWidth, MAX_WIDTH);
  for (let width = startWidth; width >= MIN_WIDTH; width = Math.floor(width / 2)) {
    for (const quality of QUALITIES) {
      const pipeline = sharp(sourceBytes).rotate();
      if (width < sourceWidth) {
        pipeline.resize({ width, withoutEnlargement: true });
      }
      const { data, info } = await pipeline.webp({ quality, effort: 6 }).toBuffer({ resolveWithObject: true });
      if (data.length === 0) continue;
      if (!best || data.length < best.data.length) {
        best = { data, quality, width: info.width, height: info.height };
      }
      if (data.length <= MAX_REFERENCE_BYTES) {
        await atomicWriteFile(output, data);
        return { file: output, bytes: data.length, quality, width: info.width, height: info.height };
      }
    }
  }

  if (!best) throw new Error(`Could not encode ${input} as WebP`);
  if (best.data.length > HARD_MAX_BYTES) {
    throw new Error(`${input} stays ${Math.round(best.data.length / 1024)} KB at its smallest WebP, over the ${HARD_MAX_BYTES / 1024 / 1024} MB limit`);
  }
  await atomicWriteFile(output, best.data);
  return { file: output, bytes: best.data.length, quality: best.quality, width: best.width, height: best.height };
}
