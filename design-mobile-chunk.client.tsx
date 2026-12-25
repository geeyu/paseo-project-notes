import type { PluginClientContext } from "@getpaseo/plugin/client";
import type { ChunkExtras } from "./client/lazy-chunk";
import { followText } from "./shared/i18n";
import { DesignCanvasMobileView } from "./client/design-canvas-mobile-view";

/**
 * Mobile / compact design viewer (touch artboard viewer, preview runtime, comments, and workflow
 * actions) loaded on demand on phones and narrow layouts — zero static dependency on desktop
 * workbench, DesktopDemo, or desktop RUNTIME_SOURCE.
 */
// Paseo freezes exports before running the module body; keep the default hoisted.
export default function chunk() { return { api: 1, createSurfaces }; }

function createSurfaces(_client: PluginClientContext | undefined, extras?: ChunkExtras) {
  followText(extras?.text);
  return { DesignCanvasView: DesignCanvasMobileView };
}
