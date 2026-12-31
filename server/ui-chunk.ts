import type { PluginServerContext } from "@getpaseo/plugin/server";
import { getClientChunk } from "../shared/ui-chunk";
import { CANVAS_CHUNK } from "../shared/generated/canvas-chunk-manifest";
import { COCKPIT_CHUNK } from "../shared/generated/cockpit-chunk-manifest";
import { DESIGN_DESKTOP_CHUNK } from "../shared/generated/design-desktop-chunk-manifest";
import { DESIGN_MOBILE_CHUNK } from "../shared/generated/design-mobile-chunk-manifest";
import { DIALOGS_CHUNK } from "../shared/generated/dialogs-chunk-manifest";
import { IFRAME_DESKTOP_CHUNK } from "../shared/generated/iframe-desktop-chunk-manifest";
import { IFRAME_PREVIEW_CHUNK } from "../shared/generated/iframe-preview-chunk-manifest";
import { PROMPT_CHUNK } from "../shared/generated/prompt-chunk-manifest";
import { QUICK_CHUNK } from "../shared/generated/quick-chunk-manifest";
import { UI_CHUNK } from "../shared/generated/ui-chunk-manifest";
import { createClientChunkHandler } from "./client-chunks";
import canvasCode from "./generated/canvas-chunk.txt";
import cockpitCode from "./generated/cockpit-chunk.txt";
import designDesktopCode from "./generated/design-desktop-chunk.txt";
import designMobileCode from "./generated/design-mobile-chunk.txt";
import dialogsCode from "./generated/dialogs-chunk.txt";
import iframeDesktopCode from "./generated/iframe-desktop-chunk.txt";
import iframePreviewCode from "./generated/iframe-preview-chunk.txt";
import promptCode from "./generated/prompt-chunk.txt";
import quickCode from "./generated/quick-chunk.txt";
import code from "./generated/ui-chunk.txt";

export function registerClientChunks(server: Pick<PluginServerContext, "handle">) {
  return server.handle(getClientChunk, createClientChunkHandler([
    { ...UI_CHUNK, code },
    { ...COCKPIT_CHUNK, code: cockpitCode },
    { ...DIALOGS_CHUNK, code: dialogsCode },
    { ...DESIGN_DESKTOP_CHUNK, code: designDesktopCode },
    { ...DESIGN_MOBILE_CHUNK, code: designMobileCode },
    { ...PROMPT_CHUNK, code: promptCode },
    { ...QUICK_CHUNK, code: quickCode },
    { ...CANVAS_CHUNK, code: canvasCode },
    { ...IFRAME_DESKTOP_CHUNK, code: iframeDesktopCode },
    { ...IFRAME_PREVIEW_CHUNK, code: iframePreviewCode },
  ]));
}
