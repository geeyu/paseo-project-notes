import type { PluginTheme } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/ui";
import { QueryClient, QueryClientContext, QueryClientProvider } from "@tanstack/react-query";
import { useContext, useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from "react";
import { Pressable, Text, View } from "react-native";
import { t } from "../../shared/text";
import { NO_WRAP_LABEL, control, fontSize, hairline, hoverable, iconSize, radius, space, toneColor } from "../kit";
import { statusColorToken, statusLabel } from "../primitives/task-status";
import { DesignPill, FOOTER_HIT_SLOP, TYPE_LABEL, type FooterNote } from "./design-pill";

let sharedDialogQueryClient: QueryClient | null = null;
let sharedDialogRefs = 0;

// Single-owner coordination for Space-level (agentId-less) dialogs so multiple mounted tabs in the same Space
// never render overlapping DesignDialog overlays simultaneously.
const workspaceFooters = new Map<string, symbol[]>();
let spaceDialogOwner: { seq: number; token: symbol } | null = null;
let ownerVersion = 0;
const ownerListeners = new Set<() => void>();
const emitOwnerChange = () => { ownerVersion += 1; for (const listener of ownerListeners) listener(); };
const subscribeOwner = (listener: () => void) => { ownerListeners.add(listener); return () => { ownerListeners.delete(listener); }; };

function registerWorkspaceFooter(workspaceId: string, token: symbol): () => void {
  const list = workspaceFooters.get(workspaceId) ?? [];
  workspaceFooters.set(workspaceId, [...list.filter(item => item !== token), token]);
  return () => {
    const current = workspaceFooters.get(workspaceId);
    if (current) {
      const remaining = current.filter(item => item !== token);
      if (remaining.length) workspaceFooters.set(workspaceId, remaining);
      else workspaceFooters.delete(workspaceId);
    }
    if (spaceDialogOwner?.token === token) {
      spaceDialogOwner = null;
      emitOwnerChange();
    }
  };
}

function claimSpaceLevelDialog(seq: number, workspaceId: string, token: symbol): void {
  if (spaceDialogOwner && spaceDialogOwner.seq === seq) return;
  const list = workspaceFooters.get(workspaceId);
  if (list && list.length > 0 && list[list.length - 1] !== token) return;
  spaceDialogOwner = { seq, token };
  emitOwnerChange();
}

function getSharedDialogQueryClient(): QueryClient {
  if (!sharedDialogQueryClient) {
    sharedDialogQueryClient = new QueryClient({
      defaultOptions: { queries: { gcTime: 60_000, retry: false } },
    });
  }
  return sharedDialogQueryClient;
}

/** Releases the shared fallback QueryClient and dialog ownership state on plugin unload. */
export function disposeDialogQueryClient(): void {
  sharedDialogRefs = 0;
  sharedDialogQueryClient?.clear();
  sharedDialogQueryClient = null;
  spaceDialogOwner = null;
  workspaceFooters.clear();
}

/** Coordinates single-owner rendering for Space-level dialogs across multiple tabs in the same workspace. */
export function useSpaceDialogOwnership<T extends { seq: number; agentId?: string }>(
  agentId: string,
  workspaceId: string | null,
  rawDialog: T | null,
): T | null {
  const [ownerToken] = useState(() => Symbol(`chat-footer:${agentId}`));
  const ownerSnap = useSyncExternalStore(subscribeOwner, () => ownerVersion, () => ownerVersion);
  useEffect(() => (workspaceId ? registerWorkspaceFooter(workspaceId, ownerToken) : undefined), [workspaceId, ownerToken]);
  useEffect(() => () => {
    if (spaceDialogOwner?.token === ownerToken) {
      spaceDialogOwner = null;
      emitOwnerChange();
    }
  }, [ownerToken]);

  const isSpaceLevelDialog = Boolean(rawDialog && !rawDialog.agentId && workspaceId);
  useEffect(() => {
    if (isSpaceLevelDialog && rawDialog && workspaceId) {
      claimSpaceLevelDialog(rawDialog.seq, workspaceId, ownerToken);
      return;
    }
    if (!rawDialog && spaceDialogOwner?.token === ownerToken) {
      spaceDialogOwner = null;
      emitOwnerChange();
    }
  }, [isSpaceLevelDialog, rawDialog, workspaceId, ownerToken, ownerSnap]);

  if (isSpaceLevelDialog && rawDialog) {
    return spaceDialogOwner !== null && spaceDialogOwner.seq === rawDialog.seq && spaceDialogOwner.token === ownerToken
      ? rawDialog
      : null;
  }
  return rawDialog;
}

/** Reuses the ancestor QueryClient when present; otherwise shares one short-lived client cleared on dialog close. */
export function DialogQueryBoundary({ children }: { children: ReactNode }) {
  const parent = useContext(QueryClientContext);
  const fallback = useMemo(() => (parent ? null : getSharedDialogQueryClient()), [parent]);
  useEffect(() => {
    if (!fallback) return;
    sharedDialogRefs += 1;
    return () => {
      sharedDialogRefs = Math.max(0, sharedDialogRefs - 1);
      if (sharedDialogRefs === 0) fallback.clear();
    };
  }, [fallback]);
  return fallback ? <QueryClientProvider client={fallback}>{children}</QueryClientProvider> : <>{children}</>;
}

export interface UnboundFooterBarProps {
  theme: PluginTheme;
  compact: boolean;
  spaceDesignPill: string | null;
  onOpenSpaceDesign(): void;
  onOpenBindPicker(): void;
}

/** Ultra-light 1-line unbound chat footer (optional Space design pill + Bind action; no duplicate Cockpit button). */
export function UnboundFooterBar({
  theme,
  compact,
  spaceDesignPill,
  onOpenSpaceDesign,
  onOpenBindPicker,
}: UnboundFooterBarProps) {
  const { colors } = theme;
  return (
    <View style={{ paddingHorizontal: space.md, paddingBottom: space.xs }}>
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.xs + 2, minHeight: control.sm }}>
        {spaceDesignPill ? (
          <DesignPill theme={theme} label={spaceDesignPill} compact={compact} variant="space" onPress={onOpenSpaceDesign} />
        ) : null}

        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("boot.chatFooterBind")}
          onPress={onOpenBindPicker}
          hitSlop={FOOTER_HIT_SLOP}
          style={state => {
            const { pressed, hovered } = hoverable(state);
            return {
              flexDirection: "row", alignItems: "center", flexShrink: 0, gap: space.xs,
              minHeight: control.sm - 2, paddingHorizontal: space.xs + 2, borderRadius: radius.md,
              backgroundColor: pressed || hovered ? colors.surface1 : "transparent",
            };
          }}
        >
          <Icon name="Link2" size={iconSize.sm} color={colors.foregroundMuted} />
          <Text style={{ ...NO_WRAP_LABEL, fontSize: fontSize.meta, color: colors.foregroundMuted }}>{t("boot.chatFooterBind")}</Text>
        </Pressable>
      </View>
    </View>
  );
}

export interface BoundTaskBarProps {
  theme: PluginTheme;
  compact: boolean;
  activeNote: FooterNote;
  extraNotesCount: number;
  designPill: string | null;
  onOpenTask(target: FooterNote): void;
  onCycleNextNote(): void;
  onOpenDesign(): void;
}

/**
 * Bound 1-line Backlinks bar (task pill -> centered TaskDialog + optional multi-task switcher & design pill).
 * In compact mode (390px), secondary type/status/auto badges hide so the title always keeps >= 55% width.
 */
export function BoundTaskBar({
  theme,
  compact,
  activeNote,
  extraNotesCount,
  designPill,
  onOpenTask,
  onCycleNextNote,
  onOpenDesign,
}: BoundTaskBarProps) {
  const { colors } = theme;
  const accentText = toneColor(theme, "accent", "text");
  const type = activeNote.workType ?? "requirement";
  const typeColor = type === "bug" ? toneColor(theme, "warning", "text") : type === "chore" ? colors.foregroundMuted : toneColor(theme, "info", "text");
  const statusDotColor = statusColorToken(activeNote.status, theme);

  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs + 2, minHeight: compact ? control.compactSm : control.sm, paddingHorizontal: space.sm, borderRadius: radius.md, borderWidth: hairline, borderColor: colors.border, backgroundColor: colors.surface1 }}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t("boot.chatFooterOpen", { title: activeNote.title })}
        onPress={() => onOpenTask(activeNote)}
        hitSlop={{ top: 6, bottom: 6 }}
        style={({ pressed }) => ({ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: space.xs + 2, paddingVertical: space.xs, opacity: pressed ? 0.7 : 1 })}
      >
        <View style={{ width: 7, height: 7, borderRadius: radius.full, backgroundColor: statusDotColor, flexShrink: 0 }} />
        {!compact ? <Text style={{ ...NO_WRAP_LABEL, fontSize: fontSize.meta, fontWeight: "600", color: typeColor }}>{t(TYPE_LABEL[type])}</Text> : null}
        {!compact && (activeNote.origin === "auto" || activeNote.lastActor === "reconciler") ? (
          <View testID="chat-footer-auto-badge" style={{ paddingHorizontal: space.xs + 1, paddingVertical: 1, borderRadius: radius.md, backgroundColor: colors.surface2, flexShrink: 0 }}>
            <Text style={{ ...NO_WRAP_LABEL, fontSize: fontSize.meta, fontWeight: "500", color: colors.foregroundMuted }}>{t("boot.chatFooterAutoBadge")}</Text>
          </View>
        ) : null}
        <Text numberOfLines={1} style={{ flex: 1, flexShrink: 1, minWidth: 0, fontSize: fontSize.small, fontWeight: "500", color: colors.foreground }}>
          {activeNote.title}
        </Text>
        {!compact ? <Text style={{ ...NO_WRAP_LABEL, fontSize: fontSize.meta, color: colors.foregroundMuted }}>{statusLabel(activeNote.status)}</Text> : null}
      </Pressable>

      {extraNotesCount > 0 ? (
        <Pressable
          testID="chat-footer-task-switcher"
          accessibilityRole="button"
          accessibilityLabel={t("boot.chatFooterSwitchTask")}
          hitSlop={FOOTER_HIT_SLOP}
          onPress={onCycleNextNote}
          style={({ pressed }) => ({ flexShrink: 0, paddingHorizontal: space.xs + 2, paddingVertical: 2, borderRadius: radius.full, borderWidth: hairline, borderColor: colors.border, backgroundColor: colors.surface2, opacity: pressed ? 0.7 : 1 })}
        >
          <Text style={{ ...NO_WRAP_LABEL, fontSize: fontSize.meta, fontWeight: "600", color: accentText, fontVariant: ["tabular-nums"] }}>
            {t("boot.chatFooterMoreTasks", { count: extraNotesCount })}
          </Text>
        </Pressable>
      ) : null}

      {designPill ? <DesignPill theme={theme} label={designPill} compact={compact} variant="bound" onPress={onOpenDesign} /> : null}
    </View>
  );
}
