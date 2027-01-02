import { ArchivePanel } from "./archive";
import { NotesSurfaceBase, type NotesSurfaceBaseProps } from "./board-base";
import type { BoardLazyChunks } from "./board-chunks";
import { CrossTreeGraphModal } from "./entity/cross-tree-graph-modal";
import { EntityBacklinksPanel } from "./entity/entity-backlinks-panel";
import { GlobalEntitySearchModal } from "./entity/global-entity-search-modal";
import { PortfolioViewsModal } from "./entity/portfolio-views-modal";
import { DesignGallery } from "./design-gallery";
import { DesignCanvasOverlayHost, DesignCardMenu, NewDesignDialog } from "./design-gallery-dialogs";
import { DetailMarkButtons, NoteDetail } from "./detail";
import { EditorForm } from "./editor";
import { ExportPanel } from "./export";
import { LaunchDialog } from "./launch";
import { WorkspaceBinder } from "./launch-ui";
import { OnboardingGuide } from "./onboarding";
import { ReparentPicker } from "./primitives/reparent-picker";
import { QuickManager } from "./quick-ui";
import { SpacesGlobalView } from "./spaces-global-view";
import { TaxonomyManager } from "./taxonomy";

export type { NotesServices } from "./board-controller";
export { compareItems } from "./board-controller";

const STATIC_BOARD_CHUNKS: BoardLazyChunks = {
  DesignGallery,
  DesignCanvasOverlayHost,
  DesignCardMenu,
  NewDesignDialog,
  SpacesGlobalView,
  ArchivePanel,
  TaxonomyManager,
  LaunchDialog,
  ExportPanel,
  OnboardingGuide,
  NoteDetail,
  DetailMarkButtons,
  EditorForm,
  WorkspaceBinder,
  ReparentPicker,
  QuickManager,
  GlobalEntitySearchModal,
  CrossTreeGraphModal,
  EntityBacklinksPanel,
  PortfolioViewsModal,
};

/**
 * Compatibility facade injecting all board sub-views and dialogs statically for direct mounts
 * (fixture preview and unit tests). Production `ui-chunk.client.tsx` mounts `NotesSurfaceBase`
 * directly with lazy chunk wrappers from `index.client.tsx`.
 */
export function NotesSurface(props: NotesSurfaceBaseProps) {
  return <NotesSurfaceBase {...props} chunks={props.chunks ? { ...STATIC_BOARD_CHUNKS, ...props.chunks } : STATIC_BOARD_CHUNKS} />;
}
