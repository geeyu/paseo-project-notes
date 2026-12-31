import { buildSrcdocBootScript, type SrcdocBootOptions } from "../../shared/canvas/boot-script";
import { DESIGN_CSP, escapeScript, injectHead } from "./csp";
import {
  ensureIframeRuntime,
  getCachedIframeRuntime,
  useIframeRuntime,
} from "./runtime-loader";
import type { CallRpc } from "./types";

export { DESIGN_CSP, escapeScript, type SrcdocBootOptions };

/** Builds a sandboxed artboard iframe document with CSP and desktop runtime injected. */
export type BuildSrcdoc = (html: string, options?: SrcdocBootOptions, runtimeSource?: string) => string;

/** Ensures the desktop iframe runtime chunk is loaded over RPC and cached in memory. */
export function ensureDesktopRuntime(callRpc: CallRpc): Promise<string> {
  return ensureIframeRuntime("desktop", callRpc);
}

/** Subscribes to the lazily fetched desktop iframe runtime chunk and triggers loading when `callRpc` is supplied. */
export function useDesktopRuntime(callRpc?: CallRpc): string {
  return useIframeRuntime("desktop", callRpc);
}

/** The artboard document: the CSP first, then synchronous state/motion boot + lazily fetched esbuild IIFE runtime, then the design page. */
export function buildSrcdoc(
  html: string,
  options?: SrcdocBootOptions,
  runtimeSource: string = getCachedIframeRuntime("desktop"),
): string {
  const boot = buildSrcdocBootScript(options);
  return injectHead(html, runtimeSource ? `${boot}\n${runtimeSource}` : boot);
}
