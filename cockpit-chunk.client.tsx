import type { PluginClientContext } from "@getpaseo/plugin/client";
import type { ChunkExtras } from "./client/lazy-chunk";
import { followFullText } from "./client/full-translations";
import { SpaceCockpitPanelBase } from "./client/space-cockpit-base";
import { ProjectTreeSidebarView } from "./client/sidebar-view";

// Paseo freezes exports before running the module body; keep the default hoisted.
export default function chunk() { return { api: 1, createSurfaces }; }

function createSurfaces(client: PluginClientContext, extras?: ChunkExtras) {
  followFullText(client.i18n, extras?.text);
  return {
    "project-notes": SpaceCockpitPanelBase,
    "project-tree": ProjectTreeSidebarView,
  };
}
