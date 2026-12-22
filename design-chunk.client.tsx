import type { PluginClientContext } from "@getpaseo/plugin/client";
import type { ChunkExtras } from "./client/lazy-chunk";
import { followText } from "./shared/i18n";
import { DesignCanvasView } from "./client/design-canvas-view-impl";

/**
 * Design workspace views (desktop three-column workbench, mobile canvas viewer, preview runtime, and
 * canvas translations) loaded on demand only when the user opens a design — keeping `ui-chunk` focused
 * on the project board and avoiding bundling board-only catalogs into the design chunk.
 */
// Paseo freezes exports before running the module body; keep the default hoisted.
export default function chunk() { return { api: 1, createSurfaces }; }

function createSurfaces(_client: PluginClientContext | undefined, extras?: ChunkExtras) {
  followText(extras?.text);
  return { DesignCanvasView };
}
