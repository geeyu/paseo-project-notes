import { deflateSync, Unzip, UnzipInflate, zipSync, type UnzipFile, type Zippable } from "fflate";

/** A file in a zip archive; `name` uses forward slashes. */
export interface ZipEntry {
  name: string;
  data: Buffer;
  /** Modification time in ms since the epoch. */
  mtime: number;
}

const MIN_DOS_TIME = Date.UTC(1980, 0, 2);
/** Small input slices bound worst-case single-chunk DEFLATE expansion (~4 MiB) before the byte cap aborts. */
const STREAM_CHUNK_BYTES = 4 * 1024;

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

/**
 * Reads the files of a zip archive written by `writeZip` or a common zip tool (stored or deflated).
 * Streams through `Unzip` + `UnzipInflate` in bounded slices and enforces per-file and total unpacked
 * byte limits on every decompressed chunk so zip bombs with forged headers abort before OOM.
 */
export function readZip(
  zip: Buffer,
  limits: ReadZipLimits = { maxEntries: 5000, maxBytes: 200 * 1024 * 1024 },
): ZipEntry[] {
  if (!hasEocd(zip)) throw new Error("Not a zip archive");

  const bytes = new Uint8Array(zip.buffer, zip.byteOffset, zip.byteLength);
  let seenTotal = 0;
  let declaredBytes = 0;
  let actualBytes = 0;
  let pendingFiles = 0;
  let abortError: Error | null = null;
  const entries: ZipEntry[] = [];

  const fail = (message: string): never => {
    abortError = new Error(message);
    throw abortError;
  };

  const unzipper = new Unzip((file: UnzipFile) => {
    if (abortError) throw abortError;
    seenTotal += 1;
    if (seenTotal > limits.maxEntries) {
      fail(`The zip has more than ${limits.maxEntries} files`);
    }
    if (file.name.endsWith("/")) return;
    if (isUnsafeZipPath(file.name)) {
      fail(`The zip has a file outside its own folder: ${file.name}`);
    }
    if (file.compression !== 0 && file.compression !== 8) {
      fail(`${file.name} uses an unsupported zip compression`);
    }
    if (file.originalSize !== undefined) {
      declaredBytes += file.originalSize;
      if (declaredBytes > limits.maxBytes) {
        fail(`The zip unpacks to more than ${limits.maxBytes / 1024 / 1024} MB`);
      }
    }

    const mtime = file.mtime instanceof Date && Number.isFinite(file.mtime.getTime()) ? file.mtime.getTime() : 0;
    const chunks: Buffer[] = [];
    let entryBytes = 0;
    let done = false;
    pendingFiles += 1;

    file.ondata = (err, data, final) => {
      if (abortError) throw abortError;
      if (err) {
        fail(`Broken zip archive: ${err.message}`);
      }
      if (data && data.length > 0) {
        entryBytes += data.length;
        actualBytes += data.length;
        if (actualBytes > limits.maxBytes) {
          fail(`The zip unpacks to more than ${limits.maxBytes / 1024 / 1024} MB`);
        }
        if (file.originalSize !== undefined && entryBytes > file.originalSize) {
          fail(`${file.name} is damaged in the zip`);
        }
        chunks.push(Buffer.from(data));
      }
      if (final) {
        if (file.originalSize !== undefined && entryBytes !== file.originalSize) {
          fail(`${file.name} is damaged in the zip`);
        }
        if (!done) {
          done = true;
          pendingFiles -= 1;
          entries.push({ name: file.name, data: Buffer.concat(chunks, entryBytes), mtime });
        }
      }
    };
    file.start();
  });
  unzipper.register(UnzipInflate);

  try {
    for (let offset = 0; offset < bytes.length; offset += STREAM_CHUNK_BYTES) {
      if (abortError) throw abortError;
      const end = Math.min(offset + STREAM_CHUNK_BYTES, bytes.length);
      unzipper.push(bytes.subarray(offset, end), end === bytes.length);
      if (abortError) throw abortError;
    }
  } catch (error) {
    const target = abortError ?? error;
    if (target instanceof Error && (
      target.message.startsWith("The zip ") ||
      target.message.includes("unsupported zip compression") ||
      target.message.includes("is damaged in the zip") ||
      target.message.startsWith("Broken zip archive:")
    )) {
      throw target;
    }
    const code = (target as { code?: number } | null)?.code;
    if (code === 13) throw new Error("Not a zip archive");
    throw new Error(`Broken zip archive: ${target instanceof Error ? target.message : String(target)}`);
  }

  if (abortError) throw abortError;
  if (pendingFiles > 0) throw new Error("Broken zip archive: truncated entry");
  return entries;
}
