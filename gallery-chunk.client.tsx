import type { PluginClientContext } from "@getpaseo/plugin/client";
import type { ChunkExtras } from "./client/lazy-chunk";
import { followFullText } from "./client/full-translations";
import { registerDesignCanvasPrefetch } from "./client/design-canvas-view";
import { DesignGallery } from "./client/design-gallery";
import { DesignCanvasOverlayHost, DesignCardMenu, NewDesignDialog } from "./client/design-gallery-dialogs";

// Paseo freezes exports before running the module body; keep the default hoisted.
export default function chunk() { return { api: 1, createSurfaces }; }

function createSurfaces(client: PluginClientContext, extras?: ChunkExtras) {
  followFullText(client.i18n, extras?.text);
  registerDesignCanvasPrefetch();
  return {
    DesignGallery,
    DesignCanvasOverlayHost,
    DesignCardMenu,
    NewDesignDialog,
  };
}
