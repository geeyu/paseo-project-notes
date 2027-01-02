import type { PluginClientContext } from "@getpaseo/plugin/client";
import type { ChunkExtras } from "./client/lazy-chunk";
import { followFullText } from "./client/full-translations";
import { ArchivePanel } from "./client/archive";
import { ExportPanel } from "./client/export";
import { LaunchDialog } from "./client/launch";
import { OnboardingGuide } from "./client/onboarding";
import { TaxonomyManager } from "./client/taxonomy";

// Paseo freezes exports before running the module body; keep the default hoisted.
export default function chunk() { return { api: 1, createSurfaces }; }

function createSurfaces(client: PluginClientContext, extras?: ChunkExtras) {
  followFullText(client.i18n, extras?.text);
  return {
    ArchivePanel,
    TaxonomyManager,
    LaunchDialog,
    ExportPanel,
    OnboardingGuide,
  };
}
