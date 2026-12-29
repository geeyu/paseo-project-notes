import type { PluginTheme } from "@getpaseo/plugin";
import type { ReactNode } from "react";
import * as ReactNative from "react-native";
import { t } from "../shared/text";
import { OverlayModalShell } from "./design-modal-shell";

const COMPACT_WIDTH_THRESHOLD = 560;

const rawUseWindowDimensions = typeof (ReactNative as { useWindowDimensions?: unknown }).useWindowDimensions === "function"
  ? (ReactNative as { useWindowDimensions: typeof ReactNative.useWindowDimensions }).useWindowDimensions
  : null;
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
      maxWidth={maxWidth}
      compact={isCompact}
      headerActions={actions}
      onMore={onMore}
      moreLabel={moreLabel ?? t("detail.more")}
      scroll={scroll}
    >
      {children}
    </OverlayModalShell>
  );
}
