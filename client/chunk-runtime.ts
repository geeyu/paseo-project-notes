import type { PluginClientContext } from "@getpaseo/plugin/client";
import type { ClientChunkManifest, createClientChunkRpc } from "../shared/client-chunk";
import { addDefaults, t } from "../shared/i18n";
import { kitLazy } from "../shared/locales/kit/zh-CN.json";
import { peekRuntimeSlots } from "./runtime-slots";

addDefaults({ kitLazy });

declare const require: (name: string) => unknown;

/** The minimal shape every evaluated client chunk factory must export. */
export interface EvaluatedChunk<TSurfaces = Record<string, unknown>> {
  api: number;
  createSurfaces(client: unknown, extras: unknown): TSurfaces;
}

interface CachedChunkText {
  hash: string;
  code: string;
}

// The host evaluates a fresh stub after reconnect. Only the latest source text per chunk name survives globally
// (at most 1 hash per chunk; a newer hash immediately evicts the old hash), while promises, evaluated modules
// and client contexts belong to that stub instance, so an old query client can never leak into a new connection.
const CACHE_KEY = "__paseoClientChunkTextsV1";
const globalStore = globalThis as unknown as Record<string, Map<string, CachedChunkText | string> | undefined>;
const texts = globalStore[CACHE_KEY] ?? (globalStore[CACHE_KEY] = new Map<string, CachedChunkText | string>());

function isCachedChunkText(value: CachedChunkText | string | undefined): value is CachedChunkText {
  return typeof value === "object" && value !== null && typeof value.hash === "string" && typeof value.code === "string";
}

export type ChunkRpc = ReturnType<typeof createClientChunkRpc>;
export type ChunkRpcCaller = PluginClientContext["rpc"];

/** Clears a cached chunk's fetched source text by hash or chunk name (used on eval failures and in test resets). */
export function deleteCachedChunkText(hashOrName: string): void {
  texts.delete(hashOrName);
  for (const [key, entry] of texts) {
    if (isCachedChunkText(entry) && entry.hash === hashOrName) {
      texts.delete(key);
    }
  }
}

/** Clears every globally cached chunk text (called on plugin unload/cleanup). */
export function clearCachedChunkTexts(): void {
  texts.clear();
}

/** Fetches a possibly multi-part client chunk over RPC in 1 RTT when `manifest.parts` is known, with graceful hot-reload fallback. */
export async function fetchChunkText(
  callRpc: ChunkRpcCaller,
  rpc: ChunkRpc,
  manifest: ClientChunkManifest,
  mismatch: () => Error,
): Promise<{ code: string; hash: string }> {
  // Evict any legacy hash-keyed plain string entries left over from an older hot-reloaded bundle.
  for (const [key, entry] of texts) {
    if (!isCachedChunkText(entry)) texts.delete(key);
  }
  const cached = texts.get(manifest.name);
  if (isCachedChunkText(cached) && cached.hash === manifest.hash) {
    return { code: cached.code, hash: manifest.hash };
  }

  const hintedParts =
    typeof manifest.parts === "number" && Number.isInteger(manifest.parts) && manifest.parts > 1
      ? manifest.parts
      : 1;

  interface ChunkReply {
    name: string;
    hash: string;
    api: number;
    part: number;
    parts: number;
    code: string;
  }

  let first: ChunkReply;
  type SpeculativeOutcome =
    | { ok: true; part: number; reply: ChunkReply }
    | { ok: false; part: number; error: unknown };
  let speculative: SpeculativeOutcome[] = [];

  if (hintedParts > 1) {
    // 1-RTT parallel fetch: fire part 0 and parts 1..hintedParts-1 concurrently.
    const part0Promise = callRpc(rpc, { name: manifest.name, hash: manifest.hash, part: 0 }) as Promise<ChunkReply>;
    const restPromises = Array.from({ length: hintedParts - 1 }, (_, index) => {
      const part = index + 1;
      return (callRpc(rpc, { name: manifest.name, hash: manifest.hash, part }) as Promise<ChunkReply>).then(
        reply => ({ ok: true as const, part, reply }),
        error => ({ ok: false as const, part, error }),
      );
    });
    const [firstReply, restOutcomes] = await Promise.all([part0Promise, Promise.all(restPromises)]);
    first = firstReply;
    speculative = restOutcomes;
  } else {
    first = await (callRpc(rpc, { name: manifest.name, hash: manifest.hash, part: 0 }) as Promise<ChunkReply>);
  }

  if (first.api !== manifest.api) throw mismatch();
  if (first.name !== manifest.name || first.part !== 0 || first.parts < 1) throw new Error(t("kitLazy.invalidPart"));

  let code = first.code;
  if (first.parts > 1) {
    const serverUpdated = first.hash !== manifest.hash || first.parts !== hintedParts;
    const partCodes = new Array<string | undefined>(first.parts);
    partCodes[0] = first.code;

    for (const outcome of speculative) {
      if (outcome.part >= first.parts) continue;
      if (outcome.ok) {
        const reply = outcome.reply;
        if (
          reply.api === first.api
          && reply.hash === first.hash
          && reply.name === first.name
          && reply.part === outcome.part
          && reply.parts === first.parts
        ) {
          partCodes[outcome.part] = reply.code;
        } else if (!serverUpdated) {
          throw new Error(t("kitLazy.updated"));
        }
      } else if (!serverUpdated) {
        throw outcome.error;
      }
    }

    const missingParts: number[] = [];
    for (let part = 1; part < first.parts; part += 1) {
      if (partCodes[part] === undefined) missingParts.push(part);
    }

    if (missingParts.length > 0) {
      const fetchedMissing = await Promise.all(
        missingParts.map(part =>
          callRpc(rpc, { name: first.name, hash: first.hash, part }).then(reply => {
            if (
              reply.api !== first.api
              || reply.hash !== first.hash
              || reply.name !== first.name
              || reply.part !== part
              || reply.parts !== first.parts
            ) {
              throw new Error(t("kitLazy.updated"));
            }
            return { part, code: reply.code };
          }),
        ),
      );
      for (const entry of fetchedMissing) partCodes[entry.part] = entry.code;
    }

    code = partCodes.join("");
  }

  texts.set(manifest.name, { hash: first.hash, code });
  return { code, hash: first.hash };
}

function resolveHostRequire(unavailableMessage?: (name: string) => string): (name: string) => unknown {
  if (typeof require === "function") return require;
  return (name: string) => {
    throw new Error(unavailableMessage ? unavailableMessage(name) : `Client chunk dependency unavailable: ${name}`);
  };
}

/** Evaluates a fetched CJS chunk bundle using the host's module resolver and validates its API contract. */
export function evalChunkFactory<TSurfaces = Record<string, unknown>>(
  code: string,
  manifest: ClientChunkManifest,
  mismatch: () => Error,
  unavailableMessage?: (name: string) => string,
): EvaluatedChunk<TSurfaces> {
  // The same indirect eval and host module resolver as Paseo uses for catalog bundles.
  const factory = (0, eval)(code) as (resolve: (name: string) => unknown) => { default?: () => EvaluatedChunk<TSurfaces> };
  const baseRequire = resolveHostRequire(unavailableMessage);
  let lastRequired: string | undefined;
  const resolve = (name: string) => {
    lastRequired = name;
    const shared = peekRuntimeSlots()?.sharedModules.get(name);
    if (shared !== undefined) return shared;
    return baseRequire(name);
  };
  let exported: { default?: () => EvaluatedChunk<TSurfaces> };
  try {
    exported = factory(resolve);
  } catch (error) {
    if (error instanceof Error && lastRequired) {
      error.message = `${error.message} (after require "${lastRequired}")`;
    }
    throw error;
  }
  const chunk = exported.default?.();
  if (!chunk || chunk.api !== manifest.api || typeof chunk.createSurfaces !== "function") throw mismatch();
  return chunk;
}
