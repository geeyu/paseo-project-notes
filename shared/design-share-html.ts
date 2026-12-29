import { safeJsonForScript } from "./html-utils";
import type { ExportSnapshot, ReportDesign } from "./report";
import {
  DESIGN_SHARE_BOOT_SCRIPT,
  DESIGN_SHARE_FRAME_MARKER,
  DESIGN_SHARE_FRAME_SCRIPT,
  type DesignShareRenderOptions,
  type ShareHtmlLang,
} from "./design-share/payload";
import { renderDemoRedirectDocument, renderDesignShareDocument } from "./design-share/template";

/**
 * The single-design share workbench: a read-only, offline, self-contained reader built on the
 * Obsidian & Porcelain precision design system — overview, collapsible outline, continuous
 * presentation deck, single-artboard inspection, interactive Demo Mode, infinite spatial
 * storytelling whiteboard, attached reports and comments.
 * Seamlessly collapses duplicate chrome when embedded inside Keyway (`html.kw-embed`).
 * Inline CSS/JS only; zero remote fonts, scripts or images.
 */

export {
  DESIGN_SHARE_BOOT_SCRIPT,
  DESIGN_SHARE_FRAME_SCRIPT,
  type DesignShareRenderOptions,
  type ShareHtmlLang,
};

/** Injects synchronous state/motion bootstrap + auto-height/navigation script into an exported artboard copy (idempotent). */
export function injectDesignShareFrameScript(html: string, options?: { archetype?: string }): string {
  if (html.includes(DESIGN_SHARE_FRAME_MARKER)) return html;
  let out = html;
  const archetype = options?.archetype && /^[a-z0-9-]+$/i.test(options.archetype) ? options.archetype : undefined;
  const archetypePrefix = archetype ? `window.__DC_SHARE_ARCHETYPE__=${safeJsonForScript(archetype)};` : "";
  const bootSnippet = `<script>${archetypePrefix}${DESIGN_SHARE_BOOT_SCRIPT}</script>`;
  const headOpen = /<head\b[^>]*>/i;
  if (headOpen.test(out)) out = out.replace(headOpen, match => `${match}${bootSnippet}`);
  else out = `${bootSnippet}${out}`;
  const snippet = `<script>${DESIGN_SHARE_FRAME_SCRIPT}</script>`;
  const closingBody = /<\/body>/i;
  if (closingBody.test(out)) return out.replace(closingBody, `${snippet}</body>`);
  const closingHtml = /<\/html>/i;
  if (closingHtml.test(out)) return out.replace(closingHtml, `${snippet}</html>`);
  return `${out}${snippet}`;
}

/** Tiny zero-duplication offline entry (`demo.html`) that launches `index.html?mode=demo` immediately. */
export function renderDemoRedirectHtml(title: string, options?: DesignShareRenderOptions): string {
  return renderDemoRedirectDocument(title, options);
}

/** Renders the complete self-contained offline design share HTML document. */
export function renderDesignShareHtml(
  snapshot: ExportSnapshot,
  design: ReportDesign,
  options?: DesignShareRenderOptions,
): string {
  return renderDesignShareDocument(snapshot, design, options);
}
