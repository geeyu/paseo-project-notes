import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { imageSize as probeImageSize } from "image-size";
import { atomicWriteFile } from "../atomic-io";
import { getRuntimeConfig } from "../runtime-config";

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

export interface CompressToWebpOptions {
  /** Plugin installation directories whose `node_modules/sharp` is resolved via `createRequire`. */
  pluginDirs?: readonly string[];
  /**
   * When true and `sharp` cannot be loaded at runtime, gracefully fall back to the original image
   * bytes if `image-size` validates a PNG/JPEG/WebP within the 2 MiB hard limit.
   */
  allowOriginalFallback?: boolean;
}

type SharpFn = (typeof import("sharp"))["default"];
const SHARP_PACKAGE = "sharp";
let cachedSharp: SharpFn | null = null;

function configureSharp(resolved: SharpFn): SharpFn {
  // Prevent libvips from holding native operation caches and spawning an unbounded worker pool inside the daemon.
  try { resolved.cache?.(false); } catch { /* stubbed in tests */ }
  try { resolved.concurrency?.(1); } catch { /* stubbed in tests */ }
  cachedSharp = resolved;
  return resolved;
}

function unwrapSharp(mod: unknown): SharpFn | null {
  if (typeof mod === "function") return mod as SharpFn;
  if (mod && typeof mod === "object" && typeof (mod as { default?: unknown }).default === "function") {
    return (mod as { default: SharpFn }).default;
  }
  return null;
}

function candidateSharpDirs(pluginDirs?: readonly string[]): string[] {
  const dirs: string[] = [];
  const seen = new Set<string>();
  const add = (raw: string | undefined) => {
    const trimmed = raw?.trim();
    if (!trimmed) return;
    const resolved = path.resolve(trimmed);
    if (seen.has(resolved)) return;
    seen.add(resolved);
    dirs.push(resolved);
  };
  for (const dir of pluginDirs ?? []) add(dir);
  const cli = getRuntimeConfig().env.PROJECT_NOTES_CLI?.trim();
  if (cli) add(path.resolve(path.dirname(cli), ".."));
  add(process.cwd());
  return dirs;
}

function isModuleNotFound(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  if (code === "MODULE_NOT_FOUND" || code === "ERR_MODULE_NOT_FOUND") return true;
  return error instanceof Error && /Cannot find module\b/.test(error.message);
}

/**
 * Loads `sharp` from the plugin's own `node_modules` at runtime without letting CJS bundlers inline
 * `sharp` (which loads native `.node` binaries and fails when bundled to CJS by the Paseo host).
 * In Paseo's `bundle-evaluator`, injected `require` resolves relative to the host's `app.asar`, so
 * `createRequire(<pluginDir>/package.json)` is tried first before falling back to ambient resolution.
 */
async function loadSharp(pluginDirs?: readonly string[]): Promise<SharpFn> {
  if (cachedSharp) return cachedSharp;
  const errors: unknown[] = [];
  const searchedDirs = candidateSharpDirs(pluginDirs);
  for (const dir of searchedDirs) {
    try {
      const localRequire = createRequire(path.join(dir, "package.json"));
      const resolved = unwrapSharp(localRequire(SHARP_PACKAGE));
      if (resolved) return configureSharp(resolved);
    } catch (error) {
      errors.push(error);
    }
  }
  try {
    if (typeof require === "function") {
      const resolved = unwrapSharp(require(SHARP_PACKAGE));
      if (resolved) return configureSharp(resolved);
    }
    const resolved = unwrapSharp(await import(SHARP_PACKAGE));
    if (resolved) return configureSharp(resolved);
  } catch (error) {
    errors.push(error);
  }
  const primary = errors.find((error) => !isModuleNotFound(error)) ?? errors[0];
  const detail = primary instanceof Error ? primary.message : String(primary ?? "sharp export missing");
  const hint = searchedDirs.length ? ` (searched plugin dirs: ${searchedDirs.join(", ")})` : "";
  throw new Error(`Failed to load sharp${hint}: ${detail}`);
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

const FALLBACK_IMAGE_TYPES = new Set(["png", "jpg", "jpeg", "webp"]);

/**
 * Compresses `input` (PNG, JPEG, WebP, GIF, AVIF, or macOS HEIC) to the WebP at `output` in memory via `sharp`
 * (libvips), at most 2048 px wide and normally under 500 KB: quality steps down first, then width halves.
 */
export async function compressToWebp(
  input: string,
  output: string,
  options?: CompressToWebpOptions,
): Promise<CompressedImage> {
  let sharp: SharpFn | null = null;
  let sharpError: unknown = null;
  try {
    sharp = await loadSharp(options?.pluginDirs);
  } catch (error) {
    sharpError = error;
  }

  if (!sharp) {
    if (!options?.allowOriginalFallback) throw sharpError;
    const rawBytes = await readFile(input);
    let probed: ReturnType<typeof probeImageSize>;
    try {
      probed = probeImageSize(rawBytes);
    } catch {
      throw sharpError;
    }
    const kind = probed.type?.toLowerCase() ?? "";
    if (!FALLBACK_IMAGE_TYPES.has(kind) || !probed.width || !probed.height || probed.width <= 0 || probed.height <= 0) {
      throw sharpError;
    }
    if (rawBytes.length > HARD_MAX_BYTES) {
      throw new Error(
        `${input} is ${Math.round(rawBytes.length / 1024)} KB without sharp compression, over the ${HARD_MAX_BYTES / 1024 / 1024} MB limit`,
      );
    }
    await atomicWriteFile(output, rawBytes);
    return { file: output, bytes: rawBytes.length, quality: 0, width: probed.width, height: probed.height };
  }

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
    for (let qi = 0; qi < QUALITIES.length; qi += 1) {
      const quality = QUALITIES[qi]!;
      const pipeline = sharp(sourceBytes).rotate();
      if (width < sourceWidth) {
        pipeline.resize({ width, withoutEnlargement: true });
      }
      const { data, info } = await pipeline.webp({ quality, effort: 4 }).toBuffer({ resolveWithObject: true });
      if (data.length === 0) continue;
      if (!best || data.length < best.data.length) {
        best = { data, quality, width: info.width, height: info.height };
      }
      if (data.length <= MAX_REFERENCE_BYTES) {
        await atomicWriteFile(output, data);
        return { file: output, bytes: data.length, quality, width: info.width, height: info.height };
      }
      // If even the initial quality pass exceeds 2.5x target budget and another width halving is available,
      // skip remaining intermediate quality encodes and downscale immediately (3-5x faster).
      if (qi === 0 && data.length > MAX_REFERENCE_BYTES * 2.5 && Math.floor(width / 2) >= MIN_WIDTH) {
        break;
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
