import type { PluginI18n, PluginTranslations } from "@getpaseo/plugin/client";
import {
  agentPicker as agentPickerEn,
  archive as archiveEn,
  archivePage as archivePageEn,
  bind as bindEn,
  board as boardEn,
  boardShell as boardShellEn,
  boot as bootEn,
  cockpit as cockpitEn,
  composer as composerEn,
  deferred as deferredEn,
  designGallery as designGalleryEn,
  designLibrary as designLibraryEn,
  designs as designsEn,
  detail as detailEn,
  detailUi as detailUiEn,
  editor as editorEn,
  enhance as enhanceEn,
  files as filesEn,
  filters as filtersEn,
  inboxView as inboxViewEn,
  launchStatus as launchStatusEn,
  launchUi as launchUiEn,
  library as libraryEn,
  lifecycle as lifecycleEn,
  onboarding as onboardingEn,
  peek as peekEn,
  quick as quickEn,
  reparent as reparentEn,
  reportExport as reportExportEn,
  schema as schemaEn,
  spacePanelUi as spacePanelUiEn,
  spaces as spacesEn,
  status as statusEn,
  taskPages as taskPagesEn,
  taxonomyUi as taxonomyUiEn,
  treeView as treeViewEn,
  ui as uiEn,
  workType as workTypeEn,
  workflows as workflowsEn,
} from "../shared/locales/en.json";
import {
  agentPicker as agentPickerZh,
  archive as archiveZh,
  archivePage as archivePageZh,
  bind as bindZh,
  board as boardZh,
  boardShell as boardShellZh,
  boot as bootZh,
  cockpit as cockpitZh,
  composer as composerZh,
  deferred as deferredZh,
  designGallery as designGalleryZh,
  designLibrary as designLibraryZh,
  designs as designsZh,
  detail as detailZh,
  detailUi as detailUiZh,
  editor as editorZh,
  enhance as enhanceZh,
  files as filesZh,
  filters as filtersZh,
  inboxView as inboxViewZh,
  launchStatus as launchStatusZh,
  launchUi as launchUiZh,
  library as libraryZh,
  lifecycle as lifecycleZh,
  onboarding as onboardingZh,
  peek as peekZh,
  quick as quickZh,
  reparent as reparentZh,
  reportExport as reportExportZh,
  schema as schemaZh,
  spacePanelUi as spacePanelUiZh,
  spaces as spacesZh,
  status as statusZh,
  taskPages as taskPagesZh,
  taxonomyUi as taxonomyUiZh,
  treeView as treeViewZh,
  ui as uiZh,
  workType as workTypeZh,
  workflows as workflowsZh,
} from "../shared/locales/zh-CN.json";
import {
  kitDeferred as kitDeferredEn,
  kitLazy as kitLazyEn,
  kitSend as kitSendEn,
  kitText as kitTextEn,
  kitTime as kitTimeEn,
  kitUi as kitUiEn,
} from "../shared/locales/kit/en.json";
import {
  kitDeferred as kitDeferredZh,
  kitLazy as kitLazyZh,
  kitSend as kitSendZh,
  kitText as kitTextZh,
  kitTime as kitTimeZh,
  kitUi as kitUiZh,
} from "../shared/locales/kit/zh-CN.json";
import { sdkExport } from "./boot-translations";
import { createSdkTranslator } from "./i18n-client";
import { bindTranslator, createTranslator, type Catalog, type TextSource } from "../shared/i18n";

/**
 * Client-only translation catalog bundled into lazy UI chunks.
 * Uses explicit named JSON imports so esbuild tree-shakes server & CLI namespaces (`cli`, `server*`, `reconciler`,
 * `analyze`, `media`, `tree`, `projectAction`, `kitDeferredServer`) completely out of client bundles.
 */
export const FULL_RESOURCES = {
  en: {
    agentPicker: agentPickerEn,
    archive: archiveEn,
    archivePage: archivePageEn,
    bind: bindEn,
    board: boardEn,
    boardShell: boardShellEn,
    boot: bootEn,
    cockpit: cockpitEn,
    composer: composerEn,
    deferred: deferredEn,
    designGallery: designGalleryEn,
    designLibrary: designLibraryEn,
    designs: designsEn,
    detail: detailEn,
    detailUi: detailUiEn,
    editor: editorEn,
    enhance: enhanceEn,
    files: filesEn,
    filters: filtersEn,
    inboxView: inboxViewEn,
    launchStatus: launchStatusEn,
    launchUi: launchUiEn,
    library: libraryEn,
    lifecycle: lifecycleEn,
    onboarding: onboardingEn,
    peek: peekEn,
    quick: quickEn,
    reparent: reparentEn,
    reportExport: reportExportEn,
    schema: schemaEn,
    spacePanelUi: spacePanelUiEn,
    spaces: spacesEn,
    status: statusEn,
    taskPages: taskPagesEn,
    taxonomyUi: taxonomyUiEn,
    treeView: treeViewEn,
    ui: uiEn,
    workType: workTypeEn,
    workflows: workflowsEn,
    kitDeferred: kitDeferredEn,
    kitLazy: kitLazyEn,
    kitSend: kitSendEn,
    kitText: kitTextEn,
    kitTime: kitTimeEn,
    kitUi: kitUiEn,
  },
  "zh-CN": {
    agentPicker: agentPickerZh,
    archive: archiveZh,
    archivePage: archivePageZh,
    bind: bindZh,
    board: boardZh,
    boardShell: boardShellZh,
    boot: bootZh,
    cockpit: cockpitZh,
    composer: composerZh,
    deferred: deferredZh,
    designGallery: designGalleryZh,
    designLibrary: designLibraryZh,
    designs: designsZh,
    detail: detailZh,
    detailUi: detailUiZh,
    editor: editorZh,
    enhance: enhanceZh,
    files: filesZh,
    filters: filtersZh,
    inboxView: inboxViewZh,
    launchStatus: launchStatusZh,
    launchUi: launchUiZh,
    library: libraryZh,
    lifecycle: lifecycleZh,
    onboarding: onboardingZh,
    peek: peekZh,
    quick: quickZh,
    reparent: reparentZh,
    reportExport: reportExportZh,
    schema: schemaZh,
    spacePanelUi: spacePanelUiZh,
    spaces: spacesZh,
    status: statusZh,
    taskPages: taskPagesZh,
    taxonomyUi: taxonomyUiZh,
    treeView: treeViewZh,
    ui: uiZh,
    workType: workTypeZh,
    workflows: workflowsZh,
    kitDeferred: kitDeferredZh,
    kitLazy: kitLazyZh,
    kitSend: kitSendZh,
    kitText: kitTextZh,
    kitTime: kitTimeZh,
    kitUi: kitUiZh,
  },
} as const;

export type FullResource = (typeof FULL_RESOURCES)["en"];

const defineSdkTranslations = sdkExport("defineTranslations");

/** Paseo 0.22 native translations for lazy-loaded views (never imported by the resident stub). */
export const fullTranslations: PluginTranslations<FullResource> | null =
  typeof defineSdkTranslations === "function"
    ? defineSdkTranslations({ resources: FULL_RESOURCES })
    : null;

let stopFollowingFullText: (() => void) | null = null;

/**
 * Binds the full catalog inside a lazy chunk directly to Paseo's native `client.i18n` (zero RPC round-trips),
 * staying synchronized whenever the resident stub's language changes without stacking subscriptions across reloads.
 */
export function followFullText(paseoI18n: PluginI18n | undefined, source: TextSource | undefined): () => void {
  stopFollowingFullText?.();
  stopFollowingFullText = null;
  const apply = () => {
    const locale = paseoI18n?.locale || source?.translator().language || "zh-CN";
    if (paseoI18n && fullTranslations) {
      bindTranslator(createSdkTranslator(paseoI18n, fullTranslations, FULL_RESOURCES));
      return;
    }
    const isEn = locale.toLowerCase().startsWith("en");
    const layers: Catalog[] = isEn
      ? [FULL_RESOURCES.en as unknown as Catalog]
      : [FULL_RESOURCES["zh-CN"] as unknown as Catalog, FULL_RESOURCES.en as unknown as Catalog];
    bindTranslator(createTranslator(isEn ? "en" : "zh-CN", layers));
  };
  apply();
  const unsubscribe = source?.subscribe(apply);
  const stop = () => {
    if (stopFollowingFullText === stop) stopFollowingFullText = null;
    unsubscribe?.();
  };
  stopFollowingFullText = stop;
  return stop;
}
