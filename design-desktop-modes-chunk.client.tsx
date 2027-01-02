import type { PluginClientContext } from "@getpaseo/plugin/client";
import type { ChunkExtras } from "./client/lazy-chunk";
import { followText } from "./shared/i18n";
import { DesktopCompare } from "./client/canvas/desktop-compare";
import { DesktopDemo } from "./client/canvas/desktop-demo";
import { DesktopPresent } from "./client/canvas/desktop-present";

/**
 * Secondary desktop design canvas modes (`DesktopPresent`, `DesktopDemo`, `DesktopCompare`) loaded on demand
 * when the user enters Presentation, Interactive Demo, or Version Compare — keeping `design-desktop` lean
 * and free of `perfect-freehand` / presentation ink code on initial load.
 */
// Paseo freezes exports before running the module body; keep the default hoisted.
export default function chunk() { return { api: 1, createSurfaces }; }

function createSurfaces(_client: PluginClientContext | undefined, extras?: ChunkExtras) {
  followText(extras?.text);
  return { DesktopPresent, DesktopDemo, DesktopCompare };
}
