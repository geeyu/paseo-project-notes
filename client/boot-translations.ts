import * as paseoClient from "@getpaseo/plugin/client";
import type { PluginTranslations } from "@getpaseo/plugin/client";
import {
  board as boardEn,
  boot as bootEn,
  composer as composerEn,
  designLibrary as designLibraryEn,
  detail as detailEn,
  editor as editorEn,
  files as filesEn,
  launchUi as launchUiEn,
  schema as schemaEn,
  spacePanelUi as spacePanelUiEn,
  ui as uiEn,
} from "../shared/locales/en.json";
import {
  board as boardZh,
  boot as bootZh,
  composer as composerZh,
  designLibrary as designLibraryZh,
  detail as detailZh,
  editor as editorZh,
  files as filesZh,
  launchUi as launchUiZh,
  schema as schemaZh,
  spacePanelUi as spacePanelUiZh,
  ui as uiZh,
} from "../shared/locales/zh-CN.json";
import {
  kitDeferred as kitDeferredEn,
  kitLazy as kitLazyEn,
  kitText as kitTextEn,
  kitTime as kitTimeEn,
  kitUi as kitUiEn,
} from "../shared/locales/kit/en.json";
import {
  kitDeferred as kitDeferredZh,
  kitLazy as kitLazyZh,
  kitText as kitTextZh,
  kitTime as kitTimeZh,
  kitUi as kitUiZh,
} from "../shared/locales/kit/zh-CN.json";

export const BOOT_RESOURCES = {
  en: {
    board: boardEn,
    boot: bootEn,
    composer: composerEn,
    designLibrary: designLibraryEn,
    detail: detailEn,
    editor: editorEn,
    files: filesEn,
    launchUi: launchUiEn,
    schema: schemaEn,
    spacePanelUi: spacePanelUiEn,
    ui: uiEn,
    kitDeferred: kitDeferredEn,
    kitLazy: kitLazyEn,
    kitText: kitTextEn,
    kitTime: kitTimeEn,
    kitUi: kitUiEn,
  },
  "zh-CN": {
    board: boardZh,
    boot: bootZh,
    composer: composerZh,
    designLibrary: designLibraryZh,
    detail: detailZh,
    editor: editorZh,
    files: filesZh,
    launchUi: launchUiZh,
    schema: schemaZh,
    spacePanelUi: spacePanelUiZh,
    ui: uiZh,
    kitDeferred: kitDeferredZh,
    kitLazy: kitLazyZh,
    kitText: kitTextZh,
    kitTime: kitTimeZh,
    kitUi: kitUiZh,
  },
} as const;

export type BootResource = (typeof BOOT_RESOURCES)["en"];

/** Safe accessor for optional `@getpaseo/plugin/client` exports when unit tests partially mock the module. */
export function sdkExport<K extends keyof typeof paseoClient>(name: K): (typeof paseoClient)[K] | undefined {
  try {
    return paseoClient[name];
  } catch {
    return undefined;
  }
}

const defineSdkTranslations = sdkExport("defineTranslations");

/** Paseo 0.22 native translations for the resident stub (boot, chat footer, dialogs, kit UI/time, and lazy-loader copy). */
export const bootTranslations: PluginTranslations<BootResource> | null =
  typeof defineSdkTranslations === "function"
    ? defineSdkTranslations({ resources: BOOT_RESOURCES })
    : null;
