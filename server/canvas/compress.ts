import { spawn } from "node:child_process";
import { mkdir, readFile, rename, rm, stat } from "node:fs/promises";
import path from "node:path";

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
  /** 0 when the sips fallback was used; its output has no quality setting. */
  quality: number;
  width: number;
  height: number;
}

interface ImageSize {
  width: number;
  height: number;
}

function run(command: string, args: readonly string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  // The end is a process event, so the promise is built from the child's own callbacks.
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (data: Buffer) => (stdout += data.toString()));
    child.stderr.on("data", (data: Buffer) => (stderr += data.toString()));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code: code ?? -1, stdout, stderr }));
  });
}

function pngSize(bytes: Buffer): ImageSize | null {
  if (bytes.length < 24 || bytes.readUInt32BE(0) !== 0x89504e47 || bytes.readUInt32BE(4) !== 0x0d0a1a0a) return null;
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

function jpegSize(bytes: Buffer): ImageSize | null {
  let offset = 2;
  while (offset + 9 < bytes.length) {
    if (bytes[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    const marker = bytes[offset + 1]!;
    if (marker === 0xd8 || marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      offset += 2;
      continue;
    }
    const length = bytes.readUInt16BE(offset + 2);
    const isStartOfFrame =
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf);
    if (isStartOfFrame) return { width: bytes.readUInt16BE(offset + 7), height: bytes.readUInt16BE(offset + 5) };
    offset += 2 + length;
  }
  return null;
}

function webpSize(bytes: Buffer): ImageSize | null {
  if (bytes.length < 30 || bytes.toString("ascii", 0, 4) !== "RIFF" || bytes.toString("ascii", 8, 12) !== "WEBP") return null;
  const chunk = bytes.toString("ascii", 12, 16);
  if (chunk === "VP8X") {
    return { width: 1 + bytes.readUIntLE(24, 3), height: 1 + bytes.readUIntLE(27, 3) };
  }
  if (chunk === "VP8L") {
    const bits = bytes.readUInt32LE(21);
    return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
  }
  if (chunk === "VP8 ") {
    return { width: bytes.readUInt16LE(26) & 0x3fff, height: bytes.readUInt16LE(28) & 0x3fff };
  }
  return null;
}

/** A file's pixel size: sips knows every format macOS reads, the headers cover a machine without it. */
async function imageSize(file: string): Promise<ImageSize | null> {
  const sips = await run("sips", ["-g", "pixelWidth", "-g", "pixelHeight", file]).catch(() => null);
  if (sips?.code === 0) {
    const width = /pixelWidth:\s*(\d+)/.exec(sips.stdout);
    const height = /pixelHeight:\s*(\d+)/.exec(sips.stdout);
    if (width && height) return { width: Number(width[1]), height: Number(height[1]) };
  }
  const bytes = await readFile(file).catch(() => null);
  if (!bytes) return null;
  return pngSize(bytes) ?? jpegSize(bytes) ?? webpSize(bytes);
}

async function hasCwebp(): Promise<boolean> {
  return run("cwebp", ["-version"]).then(
    (result) => result.code === 0,
    () => false,
  );
}

async function encodeCwebp(input: string, output: string, width: number | null, quality: number): Promise<boolean> {
  const args = ["-quiet", "-m", "6", "-q", String(quality)];
  if (width !== null) args.push("-resize", String(width), "0");
  args.push(input, "-o", output);
  const result = await run("cwebp", args).catch(() => null);
  return result?.code === 0;
}

async function sipsEncode(input: string, output: string, width: number | null, format: "webp" | "png"): Promise<boolean> {
  const args = ["-s", "format", format];
  if (width !== null) args.push("--resampleWidth", String(width));
  args.push(input, "--out", output);
  const result = await run("sips", args).catch(() => null);
  return result?.code === 0;
}

/**
 * Compresses `input` (PNG, JPEG, WebP or HEIC) to the WebP at `output`, at most 2048 px wide and
 * normally under 500 KB: quality steps down first, then the width halves. The caller names the
 * output, so the same image always lands on the same file.
 */
export async function compressToWebp(input: string, output: string): Promise<CompressedImage> {
  const source = await imageSize(input);
  if (!source) throw new Error(`Could not read the size of ${input}; is it a PNG, JPEG, WebP or HEIC image?`);
  /** cwebp has no HEIC decoder, and may fail on other inputs; sips takes over from there. */
  let withCwebp = await hasCwebp();
  await mkdir(path.dirname(output), { recursive: true });

  type Candidate = { file: string; bytes: number; quality: number };
  let best: Candidate | null = null;

  const startWidth = Math.min(source.width, MAX_WIDTH);
  for (let width = startWidth; width >= MIN_WIDTH; width = Math.floor(width / 2)) {
    const resize = source.width > width ? width : null;
    const qualities = withCwebp ? QUALITIES : [0];
    for (const quality of qualities) {
      const temporary = `${output}.${process.pid}-${width}-${quality}.tmp`;
      let encoded = withCwebp && (await encodeCwebp(input, temporary, resize, quality));
      let encodedQuality = quality;
      if (!encoded) {
        // sips reads HEIC and other formats cwebp does not; a temporary PNG lets cwebp finish the job.
        const converted = `${temporary}.source.png`;
        const readable = await sipsEncode(input, converted, resize, "png");
        if (readable) {
          encoded = await encodeCwebp(converted, temporary, null, quality);
          await rm(converted, { force: true });
        }
        if (!encoded) {
          withCwebp = false;
          encoded = await sipsEncode(input, temporary, resize, "webp");
          encodedQuality = 0;
        }
      }
      if (!encoded) {
        await rm(temporary, { force: true });
        continue;
      }
      const info = await stat(temporary).catch(() => null);
      if (!info?.isFile() || info.size === 0) {
        await rm(temporary, { force: true });
        continue;
      }
      if (best && best.bytes <= info.size) {
        await rm(temporary, { force: true });
        continue;
      }
      if (best) await rm(best.file, { force: true });
      best = { file: temporary, bytes: info.size, quality: encodedQuality };
      if (info.size <= MAX_REFERENCE_BYTES) {
        await rename(temporary, output);
        const bytes = await readFile(output);
        const dimensions = webpSize(bytes);
        if (!dimensions) throw new Error(`The WebP for ${input} is not readable: ${output}`);
        return { file: output, bytes: info.size, quality: encodedQuality, ...dimensions };
      }
      // sips has no quality setting, so its next step is a smaller width, not a lower quality.
      if (!withCwebp) break;
    }
  }

  if (!best) throw new Error(`Could not encode ${input} as WebP`);
  if (best.bytes > HARD_MAX_BYTES) {
    await rm(best.file, { force: true });
    throw new Error(`${input} stays ${Math.round(best.bytes / 1024)} KB at its smallest WebP, over the ${HARD_MAX_BYTES / 1024 / 1024} MB limit`);
  }
  await rename(best.file, output);
  const bytes = await readFile(output);
  const dimensions = webpSize(bytes);
  if (!dimensions) throw new Error(`The WebP for ${input} is not readable: ${output}`);
  return { file: output, bytes: best.bytes, quality: best.quality, ...dimensions };
}
