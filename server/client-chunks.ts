import {
  CLIENT_CHUNK_REPLY_BYTES,
  clientChunkPartBudget,
  splitReply,
  type ClientChunkManifest,
} from "../shared/client-chunk";
import { addDefaults, t } from "../shared/i18n";
import { kitLazy } from "../shared/locales/kit/zh-CN.json";

addDefaults({ kitLazy });

export { CLIENT_CHUNK_REPLY_BYTES, splitReply };

interface ClientChunk extends ClientChunkManifest { code: string }
interface ChunkRequest { name: string; hash: string; part: number }

/** JSON string bytes, excluding the two surrounding quotes. Keep surrogate pairs in the same part. */
function splitChunk(chunk: ClientChunk): string[] {
  return splitReply(chunk.code, clientChunkPartBudget(chunk.name));
}

export function createClientChunkHandler(chunks: readonly ClientChunk[]) {
  // Registration keeps only source references. Partition just the requested UI, once, on its first RPC.
  // Slices share the source string; appending every character would retain large V8 string ropes.
  const entries = new Map<string, { chunk: ClientChunk; slices?: string[] }>(chunks.map(chunk => [chunk.name, { chunk }]));
  return ({ name, hash, part }: ChunkRequest) => {
    const entry = entries.get(name);
    if (!entry || !Number.isInteger(part) || part < 0 || part >= 4096) throw new Error("Unknown client chunk or part");
    entry.slices ??= splitChunk(entry.chunk);
    if (part >= entry.slices.length) throw new Error("Unknown client chunk or part");
    // A stale stub can discover the current hash at part zero. Never splice two versions on reload.
    if (part > 0 && hash !== entry.chunk.hash) throw new Error(t("kitLazy.updated"));
    return { name, hash: entry.chunk.hash, api: entry.chunk.api, part, parts: entry.slices.length, code: entry.slices[part]! };
  };
}
