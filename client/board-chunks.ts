import type { ComponentType } from "react";
import type { ArchivePanel } from "./archive";
import type { CrossTreeGraphModal } from "./entity/cross-tree-graph-modal";
import type { EntityBacklinksPanel } from "./entity/entity-backlinks-panel";
import type { GlobalEntitySearchModal } from "./entity/global-entity-search-modal";
import type { PortfolioViewsModal } from "./entity/portfolio-views-modal";
import type { DesignGallery } from "./design-gallery";
import type { DesignCanvasOverlayHost, DesignCardMenu, NewDesignDialog } from "./design-gallery-dialogs";
import type { DetailMarkButtons, NoteDetail } from "./detail";
import type { EditorForm } from "./editor";
import type { ExportPanel } from "./export";
import type { LaunchDialog } from "./launch";
import type { WorkspaceBinder } from "./launch-ui";
import type { OnboardingGuide } from "./onboarding";
import type { ReparentPicker } from "./primitives/reparent-picker";
import type { QuickManager } from "./quick-ui";
import type { SpacesGlobalView } from "./spaces-global-view";
import type { TaxonomyManager } from "./taxonomy";

type PropsOf<T> = T extends ComponentType<infer P> ? P : Record<string, unknown>;

/**
 * Lazily fetched secondary views and modal/sheet components injected into `NotesSurfaceBase` by `index.client.tsx`
 * (or supplied statically by `client/board.tsx` for synchronous tests and preview).
 */
export interface BoardLazyChunks {
  DesignGallery: ComponentType<PropsOf<typeof DesignGallery>>;
  DesignCanvasOverlayHost: ComponentType<PropsOf<typeof DesignCanvasOverlayHost>>;
  DesignCardMenu: ComponentType<PropsOf<typeof DesignCardMenu>>;
  NewDesignDialog: ComponentType<PropsOf<typeof NewDesignDialog>>;
  SpacesGlobalView: ComponentType<PropsOf<typeof SpacesGlobalView>>;
  ArchivePanel: ComponentType<PropsOf<typeof ArchivePanel>>;
  TaxonomyManager: ComponentType<PropsOf<typeof TaxonomyManager>>;
  LaunchDialog: ComponentType<PropsOf<typeof LaunchDialog>>;
  ExportPanel: ComponentType<PropsOf<typeof ExportPanel>>;
  OnboardingGuide: ComponentType<PropsOf<typeof OnboardingGuide>>;
  NoteDetail: ComponentType<PropsOf<typeof NoteDetail>>;
  DetailMarkButtons: ComponentType<PropsOf<typeof DetailMarkButtons>>;
  EditorForm: ComponentType<PropsOf<typeof EditorForm>>;
  WorkspaceBinder: ComponentType<PropsOf<typeof WorkspaceBinder>>;
  ReparentPicker: ComponentType<PropsOf<typeof ReparentPicker>>;
  QuickManager: ComponentType<PropsOf<typeof QuickManager>>;
  GlobalEntitySearchModal: ComponentType<PropsOf<typeof GlobalEntitySearchModal>>;
  CrossTreeGraphModal: ComponentType<PropsOf<typeof CrossTreeGraphModal>>;
  EntityBacklinksPanel: ComponentType<PropsOf<typeof EntityBacklinksPanel>>;
  PortfolioViewsModal: ComponentType<PropsOf<typeof PortfolioViewsModal>>;
}
