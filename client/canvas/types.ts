import type { PluginClientContext } from "@getpaseo/plugin/client";

/** An RPC caller bound to a contract, matching the one the host puts in a contributed surface. */
export type CallRpc = PluginClientContext["rpc"];

/** Message of an unknown failure, for notices. */
export function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
