import type { PluginTheme } from "@getpaseo/plugin";
import type { ReactNode } from "react";
import * as ReactNative from "react-native";
import { t } from "../shared/text";
import { OverlayModalShell } from "./design-modal-shell";
import type { ZIndexLayer } from "./platform/overlay-portal";

const COMPACT_WIDTH_THRESHOLD = 560;

function resolveUseWindowDimensions(): (() => { width: number }) | null {
  try {
    const candidate = (ReactNative as { useWindowDimensions?: unknown }).useWindowDimensions;
    return typeof candidate === "function" ? (candidate as () => { width: number }) : null;
  } catch {
    return null;
  }
}

const rawUseWindowDimensions = resolveUseWindowDimensions();
const useSafeWindowWidth = rawUseWindowDimensions ? () => rawUseWindowDimensions().width : () => 1024;

/**
 * Thin compatibility wrapper over `OverlayModalShell` for wide forms & management sheets.
 * Automatically switches to edge-to-edge fullscreen on narrow viewports so mobile surfaces never lose horizontal space.
 */
export function WideSheet({
  theme,
  title,
  icon,
  open,
  onClose,
  onMore,
  moreLabel,
  actions,
  maxWidth = 860,
  scroll = true,
  compact,
  disabled = false,
  layer,
  children,
}: {
  theme: PluginTheme;
  title: string;
  icon?: string;
  open: boolean;
  onClose(): void;
  onMore?: () => void;
  moreLabel?: string;
  actions?: ReactNode;
  maxWidth?: number;
  scroll?: boolean;
  compact?: boolean;
  disabled?: boolean;
  layer?: ZIndexLayer;
  children: ReactNode;
}) {
  const width = useSafeWindowWidth();
  const isCompact = compact ?? (width > 0 && width < COMPACT_WIDTH_THRESHOLD);
  return (
    <OverlayModalShell
      theme={theme}
      title={title}
      icon={icon}
      open={open}
      onClose={onClose}
      size={maxWidth >= 880 ? "lg" : "md"}
      layer={layer}
      maxWidth={maxWidth}
      compact={isCompact}
      disabled={disabled}
      headerActions={actions}
      onMore={onMore}
      moreLabel={moreLabel ?? t("detail.more")}
      scroll={scroll}
    >
      {children}
    </OverlayModalShell>
  );
}
