import { buildSrcdocBootScript, type SrcdocBootOptions } from "../../shared/canvas/boot-script";
import { DESIGN_CSP, escapeScript, injectHead } from "./csp";
import { RUNTIME_SOURCE } from "./generated/runtime-source";

export { DESIGN_CSP, escapeScript, RUNTIME_SOURCE, type SrcdocBootOptions };

/** Builds a sandboxed artboard iframe document with CSP and desktop runtime injected. */
export type BuildSrcdoc = (html: string, options?: SrcdocBootOptions) => string;

/** The artboard document: the CSP first, then synchronous state/motion boot + esbuild IIFE runtime, then the design page. */
export function buildSrcdoc(html: string, options?: SrcdocBootOptions): string {
  return injectHead(html, `${buildSrcdocBootScript(options)}\n${RUNTIME_SOURCE}`);
}
