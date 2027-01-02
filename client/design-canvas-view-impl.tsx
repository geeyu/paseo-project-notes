import { DesktopCompare } from "./canvas/desktop-compare";
import { DesktopDemo } from "./canvas/desktop-demo";
import { DesktopPresent } from "./canvas/desktop-present";
import { DESKTOP_MODES_CHUNK_SEAM } from "./canvas/load-desktop-modes-chunk";
import { canvasWorkspaceId, sendAgentQueued, type DesignCanvasViewProps } from "./design-canvas-api";
import { DesignCanvasDesktopView } from "./design-canvas-desktop-view";
import { DesignCanvasMobileView } from "./design-canvas-mobile-view";
import { isWeb } from "./platform/capabilities";

export { canvasWorkspaceId, sendAgentQueued, DesignCanvasDesktopView, DesignCanvasMobileView };
export type { DesignCanvasViewProps };

const globalWithSeam = globalThis as unknown as Record<string, unknown>;
if (!globalWithSeam[DESKTOP_MODES_CHUNK_SEAM]) {
  globalWithSeam[DESKTOP_MODES_CHUNK_SEAM] = { DesktopPresent, DesktopDemo, DesktopCompare };
}

/**
 * Compatibility facade combining desktop and mobile design views for direct in-process mounts
 * (fixture preview and unit tests). Production chunks import `design-canvas-desktop-view` and
 * `design-canvas-mobile-view` separately so neither chunk bundles the other platform's code.
 */
export function DesignCanvasView(props: DesignCanvasViewProps) {
  const designKey = props.designKey ?? props.entry.key;
  if (!isWeb() || props.compact) return <DesignCanvasMobileView {...props} designKey={designKey} />;
  return <DesignCanvasDesktopView {...props} designKey={designKey} />;
}
