import { DESIGN_CSP, escapeScript, injectHead } from "./csp";
import { RUNTIME_SOURCE } from "./generated/runtime-source";

export { DESIGN_CSP, escapeScript, RUNTIME_SOURCE };

/** The artboard document: the CSP first, then the esbuild-compiled IIFE runtime, then the design's own page. */
export function buildSrcdoc(html: string): string {
  return injectHead(html, RUNTIME_SOURCE);
}
