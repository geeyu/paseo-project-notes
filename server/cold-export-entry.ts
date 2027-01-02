/**
 * Cold sidecar entrypoint (`bin/cold-export.mjs`): bundles zip import/export (`fflate`),
 * offline report/share HTML rendering (`marked` + share runtime), share hub process management,
 * markdown report parsing, image compression (`sharp`/`image-size`), UI token presets,
 * and AST HTML inlining/patching (`parse5` + `css-tree` + `magic-string` + `entities`)
 * outside `index.server.ts`.
 * Loaded lazily in-process via `server/cold-loader.ts` (zero subprocess overhead).
 */
import mime from "mime";
import { bindTranslator, type Translator } from "../shared/i18n";

/** Looks up the MIME type of a file path using `mime` (kept out of `index.server.ts`). */
export function lookupMimeType(filePath: string): string {
  return mime.getType(filePath) ?? "application/octet-stream";
}

export {
  MAX_EXPORT_BYTES,
  exportDesign,
  MAX_IMPORT_BYTES,
  importDesign,
} from "./canvas/zip-exchange";
export { publishToHub } from "./canvas/publish";
export { runReportExport } from "./report-export-service";
export { buildExport, publishReport } from "./report/publisher";
export { reviveServingHub, stopExport } from "./report";
export {
  listShareHostCandidates,
  readReportServerState,
  readShareConfig,
  writeShareConfig,
} from "./report-server/config";
export { rebindHubForConfig, stopHubProcess } from "./report-server/hub-process";
export { parseMarkdown } from "./canvas/markdown";
export { renderDesignShareHtml } from "../shared/design-share-html";
export { inlineHtml, createInlineAssetMemo } from "./canvas/inline";
export { findByDcId, setInlineStyle, replaceText } from "./canvas/html-patch";
export { compressToWebp } from "./canvas/compress";
export { UI_TOKEN_PRESET_CSS } from "./canvas/generated-presets";
export {
  BUILTIN_DESIGN_TEMPLATES,
  renderBuiltinTemplateFiles,
} from "./canvas/template-builtins";
export {
  deleteDesignTemplate,
  listDesignTemplates,
  loadTemplateScaffold,
  saveDesignAsTemplate,
} from "./canvas/template-registry";

/** Synchronizes the host bundle's live i18n translator into this pre-built sidecar module. */
export function syncTranslator(next: Translator | null): void {
  bindTranslator(next);
}
