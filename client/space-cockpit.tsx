import { DesignDialog, TaskDialog } from "./design-popover";
import { DesignLinkPickerModal } from "./primitives/design-link-picker";
import { TaskNewDesignModal } from "./primitives/task-detail-shared";
import {
  SpaceCockpitPanelBase,
  type CockpitNotesServices,
  type SpaceCockpitDialogs,
  type SpaceCockpitPanelProps,
  type TaskNewDesignModalProps,
} from "./space-cockpit-base";
import { TaskCreateSheet } from "./task-create-sheet";

export { SpaceCockpitPanelBase };
export type { CockpitNotesServices, SpaceCockpitDialogs, SpaceCockpitPanelProps, TaskNewDesignModalProps };

const staticCockpitDialogs: SpaceCockpitDialogs = {
  DesignDialog,
  TaskDialog,
  TaskCreateSheet,
  DesignLinkPickerModal,
  TaskNewDesignModal,
};

/**
 * Full SpaceCockpitPanel with statically wired dialogs (`DesignDialog`, `TaskDialog`, `TaskCreateSheet`,
 * `DesignLinkPickerModal`, `TaskNewDesignModal`), preserved for synchronous tests and standalone mounts.
 * Production `cockpit-chunk` mounts `SpaceCockpitPanelBase` directly with lazy `dialogs-chunk` surfaces.
 */
export function SpaceCockpitPanel(props: SpaceCockpitPanelProps) {
  return <SpaceCockpitPanelBase {...props} dialogs={props.dialogs ?? staticCockpitDialogs} />;
}
