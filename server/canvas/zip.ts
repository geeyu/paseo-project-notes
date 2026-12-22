import { deflateSync, unzipSync, zipSync, type Zippable } from "fflate";

/** A file in a zip archive; `name` uses forward slashes. */
export interface ZipEntry {
  name: string;
  data: Buffer;
  /** Modification time in ms since the epoch. */
  mtime: number;
}

const MIN_DOS_TIME = Date.UTC(1980, 0, 2);

/** A zip archive of the entries: deflated when that is smaller, stored otherwise; UTF-8 names. */
export function writeZip(entries: readonly ZipEntry[]): Buffer {
  const input: Zippable = {};
  for (const entry of entries) {
    const bytes = new Uint8Array(entry.data.buffer, entry.data.byteOffset, entry.data.byteLength);
    // Match previous behavior: deflate only when it actually saves bytes.
    const deflated = bytes.length > 0 ? deflateSync(bytes, { level: 6 }) : bytes;
    const level = deflated.length >= bytes.length ? 0 : 6;
    const mtime = new Date(Math.max(entry.mtime, MIN_DOS_TIME));
    input[entry.name] = [bytes, { level, mtime }];
  }
  return Buffer.from(zipSync(input));
}

export interface ReadZipLimits {
  /** Most files to read. */
  maxEntries: number;
  /** Most bytes the files may add up to once unpacked. */
  maxBytes: number;
}

/** Rejects Zip-Slip entry names (absolute paths, backslashes, drive letters, NUL bytes, or `..` segments). */
function isUnsafeZipPath(name: string): boolean {
  if (!name || name.startsWith("/") || name.includes("\\") || name.includes("\0") || /^[a-z]:/i.test(name)) {
    return true;
  }
  const segments = name.split("/");
  return segments.some((segment) => segment === "..");
}

/** Checks for a PKZIP End-of-Central-Directory record so non-zip buffers report a clear error. */
function hasEocd(zip: Buffer): boolean {
  if (zip.length < 22) return false;
  const min = Math.max(0, zip.length - 22 - 0xffff);
  for (let at = zip.length - 22; at >= min; at--) {
    if (zip.readUInt32LE(at) === 0x06054b50) return true;
  }
  return false;
}

/** Reads the files of a zip archive written by `writeZip` or a common zip tool (stored or deflated). */
export function readZip(
  zip: Buffer,
  limits: ReadZipLimits = { maxEntries: 5000, maxBytes: 200 * 1024 * 1024 },
): ZipEntry[] {
  if (!hasEocd(zip)) throw new Error("Not a zip archive");

  const bytes = new Uint8Array(zip.buffer, zip.byteOffset, zip.byteLength);
  let seenTotal = 0;
  let declaredBytes = 0;
  const order: Array<{ name: string; originalSize: number; mtime: number }> = [];

  let unpacked: Record<string, Uint8Array>;
  try {
    unpacked = unzipSync(bytes, {
      filter(file) {
        seenTotal += 1;
        if (seenTotal > limits.maxEntries) {
          throw new Error(`The zip has more than ${limits.maxEntries} files`);
        }
        if (file.name.endsWith("/")) return false;
        if (isUnsafeZipPath(file.name)) {
          throw new Error(`The zip has a file outside its own folder: ${file.name}`);
        }
        if (file.compression !== 0 && file.compression !== 8) {
          throw new Error(`${file.name} uses an unsupported zip compression`);
        }
        declaredBytes += file.originalSize;
        if (declaredBytes > limits.maxBytes) {
          throw new Error(`The zip unpacks to more than ${limits.maxBytes / 1024 / 1024} MB`);
        }
        order.push({
          name: file.name,
          originalSize: file.originalSize,
          mtime: file.mtime instanceof Date && Number.isFinite(file.mtime.getTime()) ? file.mtime.getTime() : 0,
        });
        return true;
      },
    });
  } catch (error) {
    if (error instanceof Error && (
      error.message.startsWith("The zip ") ||
      error.message.includes("unsupported zip compression")
    )) {
      throw error;
    }
    const code = (error as { code?: number } | null)?.code;
    if (code === 13) throw new Error("Not a zip archive");
    throw new Error(`Broken zip archive: ${error instanceof Error ? error.message : String(error)}`);
  }

  let actualBytes = 0;
  const entries: ZipEntry[] = [];
  for (const meta of order) {
    const raw = unpacked[meta.name];
    if (!raw) throw new Error(`${meta.name} is damaged in the zip`);
    if (raw.length !== meta.originalSize) throw new Error(`${meta.name} is damaged in the zip`);
    actualBytes += raw.length;
    if (actualBytes > limits.maxBytes) {
      throw new Error(`The zip unpacks to more than ${limits.maxBytes / 1024 / 1024} MB`);
    }
    entries.push({ name: meta.name, data: Buffer.from(raw), mtime: meta.mtime });
  }
  return entries;
}
