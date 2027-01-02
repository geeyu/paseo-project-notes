import type { PluginClientContext } from "@getpaseo/plugin/client";
import type { ChunkExtras } from "./client/lazy-chunk";
import { followText } from "./shared/i18n";
import { getRuntimeSlots } from "./client/runtime-slots";
import * as bootScript from "./shared/canvas/boot-script";
import * as canvasPrompts from "./shared/canvas/prompts";
import * as rpc from "./shared/canvas/rpc";
import * as runtimeProtocol from "./shared/canvas/runtime-protocol";
import * as view from "./shared/canvas/view";
import * as workflowPresenter from "./shared/canvas/workflow-presenter";
import * as csp from "./client/canvas/csp";
import * as desktopMetaRpc from "./client/canvas/desktop-meta-rpc";
import * as runtimeLoader from "./client/canvas/runtime-loader";
import * as sharedViews from "./client/canvas/shared-views";
import * as canvasTranslations from "./client/canvas/translations";
import * as types from "./client/canvas/types";
import * as useDesignController from "./client/canvas/use-design-controller";
import * as useDesignSession from "./client/canvas/use-design-session";
import * as useDesignWorkflow from "./client/canvas/use-design-workflow";
import * as designCanvasApi from "./client/design-canvas-api";

function asSharedModule<T extends Record<string, unknown>>(mod: T): Record<string, unknown> {
  const out: Record<string, unknown> = { __esModule: true };
  for (const key of Object.keys(mod)) {
    out[key] = mod[key];
  }
  return out;
}

const PN_CANVAS_SHARED_MODULES: Readonly<Record<string, Record<string, unknown>>> = Object.freeze({
  "@pn/canvas-shared/shared-views": asSharedModule(sharedViews),
  "@pn/canvas-shared/use-design-controller": asSharedModule(useDesignController),
  "@pn/canvas-shared/use-design-session": asSharedModule(useDesignSession),
  "@pn/canvas-shared/use-design-workflow": asSharedModule(useDesignWorkflow),
  "@pn/canvas-shared/rpc": asSharedModule(rpc),
  "@pn/canvas-shared/workflow-presenter": asSharedModule(workflowPresenter),
  "@pn/canvas-shared/view": asSharedModule(view),
  "@pn/canvas-shared/runtime-protocol": asSharedModule(runtimeProtocol),
  "@pn/canvas-shared/boot-script": asSharedModule(bootScript),
  "@pn/canvas-shared/design-canvas-api": asSharedModule(designCanvasApi),
  "@pn/canvas-shared/runtime-loader": asSharedModule(runtimeLoader),
  "@pn/canvas-shared/types": asSharedModule(types),
  "@pn/canvas-shared/desktop-meta-rpc": asSharedModule(desktopMetaRpc),
  "@pn/canvas-shared/translations": asSharedModule(canvasTranslations),
  "@pn/canvas-shared/csp": asSharedModule(csp),
  "@pn/canvas-shared/prompts": asSharedModule(canvasPrompts),
});

/**
 * Lazily fetched shared runtime for all design canvas chunks (`design-desktop`, `design-desktop-modes`,
 * `design-mobile`, `canvas`). Zero bytes in `index.client.tsx`; loaded once in parallel on first canvas open.
 */
// Paseo freezes exports before running the module body; keep the default hoisted.
export default function chunk() { return { api: 1, createSurfaces }; }

function createSurfaces(_client: PluginClientContext | undefined, extras?: ChunkExtras) {
  followText(extras?.text);
  const shared = getRuntimeSlots().sharedModules;
  for (const [id, mod] of Object.entries(PN_CANVAS_SHARED_MODULES)) {
    shared.set(id, mod);
  }
  return { ready: () => null };
}
