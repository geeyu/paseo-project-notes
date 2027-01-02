import type { PluginServerContext } from "@getpaseo/plugin/server";
import { registerCanvasCheckHandlers } from "./handlers-check";
import { registerCanvasCrudHandlers } from "./handlers-crud";
import { registerCanvasExportHandlers } from "./handlers-export";
import { createCanvasHandlerRuntime, type CanvasHandlerOptions } from "./handlers-shared";

export type { CanvasHandlerOptions };

/**
 * Thin facade registering all Design Canvas RPC and subscription handlers across the CRUD,
 * quality-gate check, and zip/share/handoff export domains.
 */
export function registerHandlers(
  server: PluginServerContext,
  now: () => number = Date.now,
  options: CanvasHandlerOptions = {},
): () => void {
  const { runtime, resetGuided } = createCanvasHandlerRuntime(now, options);
  registerCanvasCrudHandlers(server, runtime);
  registerCanvasCheckHandlers(server, runtime);
  registerCanvasExportHandlers(server, runtime);
  return resetGuided;
}
