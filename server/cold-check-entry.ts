/**
 * Cold sidecar entrypoint (`bin/cold-check.mjs`): bundles deterministic HTML5/CSS/SVG/color quality
 * gates, snapshot diffing, and `parse5` link extraction outside `index.server.ts`.
 * Loaded lazily in-process via `server/cold-loader.ts` (zero subprocess overhead).
 */
import { parse, type DefaultTreeAdapterTypes } from "parse5";
import { bindTranslator, type Translator } from "../shared/i18n";

export { checkPages, summarizeFindingsByCategory } from "./canvas/check";
export { collectDesignCheckSources, missingFilesToFindings } from "./canvas/check-sources";
export { runDesignQualityGate } from "./canvas/gate-runner";
export { computeDesignDiffForDir } from "./canvas/baseline-diff";

/** Synchronizes the host bundle's live i18n translator into this pre-built sidecar module. */
export function syncTranslator(next: Translator | null): void {
  bindTranslator(next);
}

/** Where a page links onward: `<a href>` and `data-dc-link`, extracted via `parse5` AST without external or fragment targets. */
export function linksOfHtml(html: string): string[] {
  const found: string[] = [];
  const pushTarget = (rawValue: string | undefined): boolean => {
    const raw = (rawValue ?? "").trim();
    if (!raw || /^(?:[a-z][a-z0-9+.-]*:|#)/i.test(raw)) return false;
    const target = raw.replace(/^\.\//, "").replace(/[?#].*$/, "").trim();
    if (!target || found.includes(target)) return false;
    found.push(target);
    return found.length >= 24;
  };
  const doc = parse(html);
  const stack: DefaultTreeAdapterTypes.Node[] = [doc];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if ("tagName" in node && "attrs" in node) {
      const isAnchor = node.tagName.toLowerCase() === "a";
      for (const attr of node.attrs) {
        const name = attr.name.toLowerCase();
        if ((isAnchor && name === "href") || name === "data-dc-link") {
          if (pushTarget(attr.value)) return found;
        }
      }
    }
    if ("childNodes" in node && Array.isArray(node.childNodes)) {
      for (let i = node.childNodes.length - 1; i >= 0; i -= 1) {
        stack.push(node.childNodes[i]!);
      }
    }
    if ("content" in node && node.content) {
      stack.push(node.content as DefaultTreeAdapterTypes.Node);
    }
  }
  return found;
}
