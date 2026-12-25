import type { PluginClientContext } from "@getpaseo/plugin/client";
import type { ChunkExtras } from "./client/lazy-chunk";
import { followFullText } from "./client/full-translations";
import { NotesSurface } from "./client/board";
import { SpaceCockpitPanel } from "./client/space-cockpit";
import { SpaceQuickPopover } from "./client/space-popover";

// Paseo freezes exports before running the module body; keep the default hoisted.
export default function chunk() { return { api: 1, createSurfaces }; }

function createSurfaces(client: PluginClientContext, extras?: ChunkExtras) {
  followFullText(client.i18n, extras?.text);
  return {
    notes: NotesSurface,
    "project-notes": SpaceCockpitPanel,
    "space-popover": SpaceQuickPopover,
  };
}
