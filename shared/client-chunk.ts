import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export interface ClientChunkManifest { name: string; hash: string; api: number; bytes: number; parts?: number }

// Leave 8 KiB for the host's RPC envelope. Count escaped JSON bytes, not source characters.
export const CLIENT_CHUNK_REPLY_BYTES = 120 * 1024;

function jsonStringUtf8Bytes(source: string): number {
  let bytes = 2; // surrounding quotes
  for (let index = 0; index < source.length;) {
    const character = source.charCodeAt(index);
    if (character < 0x80) {
      bytes += character === 0x22 || character === 0x5c ? 2
        : character >= 0x20 ? 1
        : character === 8 || character === 9 || character === 10 || character === 12 || character === 13 ? 2 : 6;
      index += 1;
    } else if (character < 0x800) {
      bytes += 2;
      index += 1;
    } else if (character >= 0xd800 && character <= 0xdfff) {
      const next = source.charCodeAt(index + 1);
      if (character <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) { bytes += 4; index += 2; }
      else { bytes += 6; index += 1; }
    } else {
      bytes += 3;
      index += 1;
    }
  }
  return bytes;
}

/** Per-part escaped JSON string budget for `name`, leaving 1 KiB for envelope metadata keys. */
export function clientChunkPartBudget(name: string): number {
  return CLIENT_CHUNK_REPLY_BYTES - 1024 - jsonStringUtf8Bytes(name);
}

/** Cuts `source` so each part, as a JSON string, stays within `budget` bytes. Keeps surrogate pairs intact. */
export function splitReply(source: string, budget: number): string[] {
  const slices: string[] = [];
  let start = 0, bytes = 0;
  for (let index = 0; index < source.length;) {
    const character = source.charCodeAt(index);
    let size: number, units = 1;
    if (character < 0x80) {
      size = character === 0x22 || character === 0x5c ? 2
        : character >= 0x20 ? 1
        : character === 8 || character === 9 || character === 10 || character === 12 || character === 13 ? 2 : 6;
    } else if (character < 0x800) size = 2;
    else if (character >= 0xd800 && character <= 0xdfff) {
      const next = source.charCodeAt(index + 1);
      if (character <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) { size = 4; units = 2; }
      else size = 6; // JSON.stringify escapes a lone surrogate as \uXXXX.
    } else size = 3;
    if (bytes + size > budget) {
      slices.push(source.slice(start, index));
      if (slices.length >= 4096) throw new Error("Client chunk exceeds the part limit");
      start = index; bytes = 0;
    }
    bytes += size; index += units;
  }
  slices.push(source.slice(start));
  return slices;
}

/** Computes the exact RPC part count matching `splitReply(code, clientChunkPartBudget(name)).length` without allocating slices. */
export function countChunkParts(name: string, code: string): number {
  const budget = clientChunkPartBudget(name);
  let parts = 1, bytes = 0;
  for (let index = 0; index < code.length;) {
    const character = code.charCodeAt(index);
    let size: number, units = 1;
    if (character < 0x80) {
      size = character === 0x22 || character === 0x5c ? 2
        : character >= 0x20 ? 1
        : character === 8 || character === 9 || character === 10 || character === 12 || character === 13 ? 2 : 6;
    } else if (character < 0x800) size = 2;
    else if (character >= 0xd800 && character <= 0xdfff) {
      const next = code.charCodeAt(index + 1);
      if (character <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) { size = 4; units = 2; }
      else size = 6;
    } else size = 3;
    if (bytes + size > budget) {
      parts += 1;
      if (parts > 4096) throw new Error("Client chunk exceeds the part limit");
      bytes = 0;
    }
    bytes += size; index += units;
  }
  return parts;
}

export function createClientChunkRpc(name: string, names: readonly [string, ...string[]]) {
  const chunkName = z.enum(names);
  const hash = z.string().regex(/^[0-9a-f]{16}$/);
  return defineRpc({
    name,
    input: z.object({ name: chunkName, hash, part: z.number().int().min(0).max(4095) }).strict(),
    output: z.object({ name: chunkName, hash, api: z.number().int().positive(), part: z.number().int().nonnegative(), parts: z.number().int().positive().max(4096), code: z.string() }),
  });
}
