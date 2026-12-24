import {
  PAGE_ZOOM_MAX,
  PAGE_ZOOM_MIN,
  PROTOCOL_MARK,
  type FromRuntime,
  fromRuntimeSchema,
} from "../../shared/canvas/runtime-protocol";
import { buildSrcdocBootScript, type SrcdocBootOptions } from "./boot-script";
import { injectHead } from "./csp";
import { PREVIEW_SOURCE } from "./generated/preview-source";

export { PREVIEW_SOURCE };

/**
 * The scale that shows a whole artboard inside the viewer: whichever of its two sides runs out of
 * room first. Never above 100%: fitting shrinks a page, it does not blow a small one up.
 */
export function fitScale(frameWidth: number, frameHeight: number, viewportWidth: number, viewportHeight: number): number {
  if (!(frameWidth > 0) || !(frameHeight > 0) || !(viewportWidth > 0) || !(viewportHeight > 0)) return 1;
  return Math.max(PAGE_ZOOM_MIN, Math.min(1, viewportWidth / frameWidth, viewportHeight / frameHeight));
}

/**
 * The artboard document for the viewer: the CSP first, then the esbuild-compiled preview runtime, then the page itself.
 * Note: imports `csp.ts` directly (never `runtime.ts`) so the desktop runtime is never pulled into mobile/UI chunks.
 */
export function previewHtml(html: string, options?: SrcdocBootOptions): string {
  return injectHead(html, `${buildSrcdocBootScript(options)}\n${PREVIEW_SOURCE}`);
}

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

export const PREVIEW_ZOOM_BOUNDS = { min: PAGE_ZOOM_MIN, max: PAGE_ZOOM_MAX } as const;
