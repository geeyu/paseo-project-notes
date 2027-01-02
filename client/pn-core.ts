import * as authorityRefs from "../shared/authority-refs";
import * as board from "../shared/board";
import * as canvasDesign from "../shared/canvas/design";
import * as canvasTweaks from "../shared/canvas/tweaks";
import * as clientChunk from "../shared/client-chunk";
import * as composer from "../shared/composer";
import * as deferredRpc from "../shared/deferred-rpc";
import * as displayLabels from "../shared/display-labels";
import * as entityGraph from "../shared/entity-graph";
import * as files from "../shared/files";
import * as i18n from "../shared/i18n";
import * as launch from "../shared/launch";
import * as media from "../shared/media";
import * as prompts from "../shared/prompts";
import * as promptsSchema from "../shared/prompts-schema";
import * as quick from "../shared/quick";
import * as quickNote from "../shared/quick-note";
import * as reconcile from "../shared/reconcile";
import * as reportRpc from "../shared/report-rpc";
import * as reportSchema from "../shared/report-schema";
import * as schema from "../shared/schema";
import * as spaceChecklist from "../shared/space-checklist";
import * as spaceChecklistSchema from "../shared/space-checklist-schema";
import * as taxonomy from "../shared/taxonomy";
import * as taxonomySchema from "../shared/taxonomy-schema";
import * as text from "../shared/text";
import * as tree from "../shared/tree";
import * as uiChunk from "../shared/ui-chunk";
import * as workspaceStateSub from "../shared/workspace-state-sub";
import * as chunkRuntime from "./chunk-runtime";
import * as composerNotice from "./composer-notice";
import * as designModalShell from "./design-modal-shell";
import * as designPopoverBus from "./design-popover-bus";
import * as i18nClient from "./i18n-client";
import * as kit from "./kit";
import * as launchStatus from "./launch-status";
import * as lazyChunk from "./lazy-chunk";
import * as motion from "./motion";
import * as taskMutationService from "./mutations/task-mutation-service";
import * as capabilities from "./platform/capabilities";
import * as commandRegistry from "./platform/command-registry";
import * as keyScope from "./platform/key-scope";
import * as overlayPortal from "./platform/overlay-portal";
import * as storage from "./platform/storage";
import * as hostBridge from "./primitives/host-bridge";
import * as taskStatus from "./primitives/task-status";
import * as queriesKeys from "./queries/keys";
import * as runtimeSlots from "./runtime-slots";
import * as search from "./search";
import * as tokens from "./tokens";
import * as tone from "./tone";
import * as useForeground from "./use-foreground";

/**
 * Normalizes a module namespace object into a plain Hermes-safe CJS-interop exports object
 * (`__esModule: true`) so esbuild's `__toESM(require("@pn/core/..."))` resolves every named export cleanly.
 */
function asSharedModule<T extends Record<string, unknown>>(mod: T): Record<string, unknown> {
  const out: Record<string, unknown> = { __esModule: true };
  for (const key of Object.keys(mod)) {
    out[key] = mod[key];
  }
  return out;
}

/**
 * Single-copy virtual modules hosted by the resident `index.client.tsx` stub and resolved by
 * `evalChunkFactory` (`client/chunk-runtime.ts`) for every lazily fetched client chunk.
 * Must stay 1:1 with `shared/pn-core-manifest.json`.
 */
export const PN_CORE_MODULES: Readonly<Record<string, Record<string, unknown>>> = Object.freeze({
  "@pn/core/kit": asSharedModule(kit),
  "@pn/core/schema": asSharedModule(schema),
  "@pn/core/queries-keys": asSharedModule(queriesKeys),
  "@pn/core/canvas-design": asSharedModule(canvasDesign),
  "@pn/core/i18n": asSharedModule(i18n),
  "@pn/core/overlay-portal": asSharedModule(overlayPortal),
  "@pn/core/launch": asSharedModule(launch),
  "@pn/core/tone": asSharedModule(tone),
  "@pn/core/runtime-slots": asSharedModule(runtimeSlots),
  "@pn/core/chunk-runtime": asSharedModule(chunkRuntime),
  "@pn/core/i18n-client": asSharedModule(i18nClient),
  "@pn/core/tokens": asSharedModule(tokens),
  "@pn/core/lazy-chunk": asSharedModule(lazyChunk),
  "@pn/core/capabilities": asSharedModule(capabilities),
  "@pn/core/storage": asSharedModule(storage),
  "@pn/core/host-bridge": asSharedModule(hostBridge),
  "@pn/core/task-status": asSharedModule(taskStatus),
  "@pn/core/use-foreground": asSharedModule(useForeground),
  "@pn/core/design-popover-bus": asSharedModule(designPopoverBus),
  "@pn/core/composer-notice": asSharedModule(composerNotice),
  "@pn/core/board": asSharedModule(board),
  "@pn/core/client-chunk": asSharedModule(clientChunk),
  "@pn/core/ui-chunk": asSharedModule(uiChunk),
  "@pn/core/text": asSharedModule(text),
  "@pn/core/display-labels": asSharedModule(displayLabels),
  "@pn/core/taxonomy-schema": asSharedModule(taxonomySchema),
  "@pn/core/taxonomy": asSharedModule(taxonomy),
  "@pn/core/space-checklist-schema": asSharedModule(spaceChecklistSchema),
  "@pn/core/space-checklist": asSharedModule(spaceChecklist),
  "@pn/core/prompts-schema": asSharedModule(promptsSchema),
  "@pn/core/prompts": asSharedModule(prompts),
  "@pn/core/reconcile": asSharedModule(reconcile),
  "@pn/core/canvas-tweaks": asSharedModule(canvasTweaks),
  "@pn/core/media": asSharedModule(media),
  "@pn/core/quick": asSharedModule(quick),
  "@pn/core/quick-note": asSharedModule(quickNote),
  "@pn/core/deferred-rpc": asSharedModule(deferredRpc),
  "@pn/core/files": asSharedModule(files),
  "@pn/core/authority-refs": asSharedModule(authorityRefs),
  "@pn/core/workspace-state-sub": asSharedModule(workspaceStateSub),
  "@pn/core/key-scope": asSharedModule(keyScope),
  "@pn/core/report-schema": asSharedModule(reportSchema),
  "@pn/core/task-mutation-service": asSharedModule(taskMutationService),
  "@pn/core/design-modal-shell": asSharedModule(designModalShell),
  "@pn/core/tree": asSharedModule(tree),
  "@pn/core/motion": asSharedModule(motion),
  "@pn/core/launch-status": asSharedModule(launchStatus),
  "@pn/core/report-rpc": asSharedModule(reportRpc),
  "@pn/core/command-registry": asSharedModule(commandRegistry),
  "@pn/core/search": asSharedModule(search),
  "@pn/core/composer": asSharedModule(composer),
  "@pn/core/entity-graph": asSharedModule(entityGraph),
});

/** Mounts every `@pn/core/*` virtual module into `runtime-slots` so lazy chunks share one copy with `boot`. */
export function registerPnCoreModules(): void {
  const shared = runtimeSlots.getRuntimeSlots().sharedModules;
  for (const [id, mod] of Object.entries(PN_CORE_MODULES)) {
    shared.set(id, mod);
  }
}
