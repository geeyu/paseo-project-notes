import type { PluginServerContext } from "@getpaseo/plugin/server";
import { runDesignGate } from "../../shared/canvas/rpc";
import { loadColdCheck } from "../cold-loader";
import type { CanvasHandlerRuntime } from "./handlers-shared";
import * as store from "./store";
import { workspaceRoot } from "./workspace";

export function registerCanvasCheckHandlers(server: PluginServerContext, runtime: CanvasHandlerRuntime): void {
  const { now, options, assertDesignNotArchived } = runtime;

  server.handle(runDesignGate, async ({ workspaceId, slug, includeExternalUiGate, attachReport }, { paseo }) => {
    const root = await workspaceRoot(paseo, workspaceId);
    if (attachReport) {
      await assertDesignNotArchived(root, workspaceId, slug);
    }
    const { runDesignQualityGate } = await loadColdCheck({
      paseo,
      ...(options.env ? { env: options.env } : {}),
    });
    return runDesignQualityGate({
      root,
      slug,
      store,
      includeExternalUiGate: includeExternalUiGate ?? true,
      attachReport: attachReport ?? false,
      now,
      ...(options.env ? { env: options.env } : {}),
    });
  });
}
