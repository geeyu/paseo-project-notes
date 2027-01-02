import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createPluginContainer, disposeReportHub, ensureBeforeExitHook } from "./server/adapters/container";
import { registerLifecycleHooks } from "./server/adapters/hooks";
import { registerBoardRpcs } from "./server/adapters/rpc-board";
import { registerDesignRpcs } from "./server/adapters/rpc-design";
import { registerEntityRpcs } from "./server/adapters/rpc-entity";
import { registerSpaceRpcs } from "./server/adapters/rpc-space";

export { disposeReportHub };

/**
 * Paseo server plugin Composition Root:
 * constructs the DI container, attaches lifecycle hooks & RPC adapters, and returns `dispose()`.
 */
export default function contribute(server: PluginServerContext) {
  const container = createPluginContainer(server);
  registerLifecycleHooks(server, container);
  registerDesignRpcs(container);
  registerSpaceRpcs(container);
  registerBoardRpcs(container);
  registerEntityRpcs(container);
  ensureBeforeExitHook();
  return () => container.dispose();
}
