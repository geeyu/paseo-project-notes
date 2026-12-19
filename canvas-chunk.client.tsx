import type { PluginClientContext } from "@getpaseo/plugin/client";
import type { ChunkExtras } from "./client/lazy-chunk";
import { followText } from "./shared/i18n";
import { mountCanvas } from "./client/canvas/canvas";

/**
 * The desktop web design canvas (mountCanvas and its DOM runtime), loaded on demand by the UI chunk so the
 * resident bundle and every phone view stay free of the whiteboard code. The host evaluates this module the
 * same way as every other client chunk.
 */
// Paseo freezes exports before running the module body; keep the default hoisted.
export default function chunk() { return { api: 1, createSurfaces }; }

function createSurfaces(_client: PluginClientContext, extras?: ChunkExtras) {
  followText(extras?.text);
  return { mountCanvas };
}
