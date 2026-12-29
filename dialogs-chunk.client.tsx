import type { PluginClientContext } from "@getpaseo/plugin/client";
import type { ChunkExtras } from "./client/lazy-chunk";
import { followFullText } from "./client/full-translations";
import { BindPicker } from "./client/chat-footer/bind-modal";
import { registerDesignCanvasPrefetch } from "./client/design-canvas-view";
import { DesignDialog, TaskDialog } from "./client/design-popover";

// Paseo freezes exports before running the module body; keep the default hoisted.
export default function chunk() { return { api: 1, createSurfaces }; }

function createSurfaces(client: PluginClientContext, extras?: ChunkExtras) {
  followFullText(client.i18n, extras?.text);
  registerDesignCanvasPrefetch();
  return {
    DesignDialog,
    TaskDialog,
    BindPicker,
  };
}
