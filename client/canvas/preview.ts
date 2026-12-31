import {
  PAGE_ZOOM_MIN,
  PROTOCOL_MARK,
  type FromRuntime,
  fromRuntimeSchema,
} from "../../shared/canvas/runtime-protocol";
import { buildSrcdocBootScript, type SrcdocBootOptions } from "../../shared/canvas/boot-script";
import { injectHead } from "./csp";
import {
  ensureIframeRuntime,
  getCachedIframeRuntime,
  useIframeRuntime,
} from "./runtime-loader";
import type { CallRpc } from "./types";

export type { SrcdocBootOptions };

/** Ensures the mobile preview iframe runtime chunk is loaded over RPC and cached in memory. */
export function ensurePreviewRuntime(callRpc: CallRpc): Promise<string> {
  return ensureIframeRuntime("preview", callRpc);
}

/** Subscribes to the lazily fetched mobile preview iframe runtime chunk and triggers loading when `callRpc` is supplied. */
export function usePreviewRuntime(callRpc?: CallRpc): string {
  return useIframeRuntime("preview", callRpc);
}

/**
 * The scale that shows a whole artboard inside the viewer: whichever of its two sides runs out of
 * room first. Never above 100%: fitting shrinks a page, it does not blow a small one up.
 */
export function fitScale(frameWidth: number, frameHeight: number, viewportWidth: number, viewportHeight: number): number {
  if (!(frameWidth > 0) || !(frameHeight > 0) || !(viewportWidth > 0) || !(viewportHeight > 0)) return 1;
  return Math.max(PAGE_ZOOM_MIN, Math.min(1, viewportWidth / frameWidth, viewportHeight / frameHeight));
}

/**
 * The scale that fits an artboard's width into the viewer without enlarging above 100%.
 * Used for non-fixed tall artboards (e.g. 1440×2600 architecture diagrams) on narrow phones
 * so they fill the 390px viewport width instead of shrinking into a thin vertical strip.
 */
export function fitWidthScale(frameWidth: number, viewportWidth: number): number {
  if (!(frameWidth > 0) || !(viewportWidth > 0)) return 1;
  return Math.max(PAGE_ZOOM_MIN, Math.min(1, viewportWidth / frameWidth));
}

/**
 * The artboard document for the viewer: the CSP first, then synchronous state/motion boot + lazily fetched preview
 * runtime, then the page itself. Imports `csp.ts` directly (never `runtime.ts`) so the desktop runtime is never
 * pulled into mobile/UI chunks.
 */
export function buildPreviewSrcdoc(
  html: string,
  options?: SrcdocBootOptions,
  runtimeSource: string = getCachedIframeRuntime("preview"),
): string {
  const boot = buildSrcdocBootScript(options);
  return injectHead(html, runtimeSource ? `${boot}\n${runtimeSource}` : boot);
}

/** Backward-compatible alias for `buildPreviewSrcdoc`. */
export const previewHtml = buildPreviewSrcdoc;

/**
 * A message from a previewed artboard, validated in full: a design's own scripts post to the same
 * window, so anything else is dropped.
 */
export function parseRuntimeMessage(value: unknown): FromRuntime | null {
  if (typeof value !== "object" || value === null) return null;
  if (!("mark" in value) || value.mark !== PROTOCOL_MARK) return null;
  const parsed = fromRuntimeSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}
