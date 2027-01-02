import type { PluginClientContext } from "@getpaseo/plugin/client";
import type { ChunkExtras } from "./client/lazy-chunk";
import { followFullText } from "./client/full-translations";
import { CrossTreeGraphModal } from "./client/entity/cross-tree-graph-modal";
import { EntityBacklinksPanel } from "./client/entity/entity-backlinks-panel";
import { GlobalEntitySearchModal } from "./client/entity/global-entity-search-modal";
import { PortfolioViewsModal } from "./client/entity/portfolio-views-modal";

// Paseo freezes exports before running the module body; keep the default hoisted.
export default function chunk() { return { api: 1, createSurfaces }; }

function createSurfaces(client: PluginClientContext, extras?: ChunkExtras) {
  followFullText(client.i18n, extras?.text);
  return {
    GlobalEntitySearchModal,
    CrossTreeGraphModal,
    EntityBacklinksPanel,
    PortfolioViewsModal,
  };
}
