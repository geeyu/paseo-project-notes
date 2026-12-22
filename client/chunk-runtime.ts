import type { PluginClientContext } from "@getpaseo/plugin/client";
import type { ClientChunkManifest, createClientChunkRpc } from "../shared/client-chunk";
import { addDefaults, t } from "../shared/i18n";
import { kitLazy } from "../shared/locales/kit/zh-CN.json";

addDefaults({ kitLazy });

declare const require: (name: string) => unknown;

/** The minimal shape every evaluated client chunk factory must export. */
export interface EvaluatedChunk<TSurfaces = Record<string, unknown>> {
  api: number;
  createSurfaces(client: unknown, extras: unknown): TSurfaces;
}

// The host evaluates a fresh stub after reconnect. Only source text survives globally; promises, evaluated modules
// and client contexts belong to that stub instance, so an old query client can never leak into a new connection.
const CACHE_KEY = "__paseoClientChunkTextsV1";
const globalStore = globalThis as unknown as Record<string, Map<string, string> | undefined>;
const texts = globalStore[CACHE_KEY] ?? (globalStore[CACHE_KEY] = new Map<string, string>());

export type ChunkRpc = ReturnType<typeof createClientChunkRpc>;
export type ChunkRpcCaller = PluginClientContext["rpc"];

/** Clears a cached chunk's fetched source text (used on eval failures and in test resets). */
export function deleteCachedChunkText(hash: string): void {
  texts.delete(hash);
}

/** Fetches a possibly multi-part client chunk over RPC and caches its assembled source text by content hash. */
export async function fetchChunkText(
  callRpc: ChunkRpcCaller,
  rpc: ChunkRpc,
  manifest: ClientChunkManifest,
  mismatch: () => Error,
): Promise<{ code: string; hash: string }> {
  const cached = texts.get(manifest.hash);
  if (cached !== undefined) return { code: cached, hash: manifest.hash };
  const first = await callRpc(rpc, { name: manifest.name, hash: manifest.hash, part: 0 });
  if (first.api !== manifest.api) throw mismatch();
  if (first.name !== manifest.name || first.part !== 0 || first.parts < 1) throw new Error(t("kitLazy.invalidPart"));
  let code = first.code;
  if (first.parts > 1) {
    const rest = await Promise.all(
      Array.from({ length: first.parts - 1 }, (_, index) => {
        const part = index + 1;
        return callRpc(rpc, { name: first.name, hash: first.hash, part }).then(reply => {
          if (reply.api !== first.api || reply.hash !== first.hash || reply.name !== first.name || reply.part !== part || reply.parts !== first.parts) {
            throw new Error(t("kitLazy.updated"));
          }
          return reply.code;
        });
      }),
    );
    code += rest.join("");
  }
  texts.set(first.hash, code);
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
  const chunk = factory(resolveHostRequire(unavailableMessage)).default?.();
  if (!chunk || chunk.api !== manifest.api || typeof chunk.createSurfaces !== "function") throw mismatch();
  return chunk;
}
