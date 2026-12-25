import type { PluginClientContext } from "@getpaseo/plugin/client";
import type { ChunkExtras } from "./client/lazy-chunk";
import { followText } from "./shared/i18n";
import { DesignCanvasDesktopView } from "./client/design-canvas-desktop-view";

/**
 * Desktop design workspace (three-column workbench, presentation deck, interactive demo, and
 * canvas translations) loaded on demand only on desktop web — keeping `ui-chunk` focused on
 * the project board and completely decoupled from the mobile viewer chunk.
 */
// Paseo freezes exports before running the module body; keep the default hoisted.
export default function chunk() { return { api: 1, createSurfaces }; }

function createSurfaces(_client: PluginClientContext | undefined, extras?: ChunkExtras) {
  followText(extras?.text);
  return { DesignCanvasView: DesignCanvasDesktopView };
}
