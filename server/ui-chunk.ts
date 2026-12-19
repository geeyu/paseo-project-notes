import type { PluginServerContext } from "@getpaseo/plugin/server";
import { getClientChunk } from "../shared/ui-chunk";
import { CANVAS_CHUNK } from "../shared/generated/canvas-chunk-manifest";
import { PROMPT_CHUNK } from "../shared/generated/prompt-chunk-manifest";
import { QUICK_CHUNK } from "../shared/generated/quick-chunk-manifest";
import { UI_CHUNK } from "../shared/generated/ui-chunk-manifest";
import { createClientChunkHandler } from "./client-chunks";
import canvasCode from "./generated/canvas-chunk.txt";
import promptCode from "./generated/prompt-chunk.txt";
import quickCode from "./generated/quick-chunk.txt";
import code from "./generated/ui-chunk.txt";

export function registerClientChunks(server: Pick<PluginServerContext, "handle">) {
  return server.handle(getClientChunk, createClientChunkHandler([
    { ...UI_CHUNK, code }, { ...PROMPT_CHUNK, code: promptCode }, { ...QUICK_CHUNK, code: quickCode }, { ...CANVAS_CHUNK, code: canvasCode },
  ]));
}
