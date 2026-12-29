import type { PluginTheme } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/ui";
import { Pressable, Text } from "react-native";
import type { BoardItem } from "../../shared/board";
import type { ChatNote, DesignStatus } from "../../shared/launch";
import { t } from "../../shared/text";
import type { NotesServices } from "../board-controller";
import { clampedPillLabel, control, fontSize, hairline, hoverable, iconSize, radius, space, toneColor } from "../kit";
import { isWeb } from "../platform/capabilities";

export type FooterNote = ChatNote & { lastActor?: BoardItem["lastActor"] };
export type FooterServices = NotesServices & {
  openTaskDialog?: (itemId: string, agentId?: string) => boolean;
  openCockpit?: (workspaceId: string, tab?: "space" | "global") => void;
};

export const TYPE_LABEL = {
  requirement: "boot.chatFooterRequirement",
  bug: "boot.chatFooterBug",
  chore: "boot.chatFooterChore",
} as const;
export const TYPE_TONE = { requirement: "info", bug: "warning", chore: "neutral" } as const;
export const TYPE_ICON = { requirement: "Sparkles", bug: "Bug", chore: "Wrench" } as const;
export const FOOTER_HIT_SLOP = { top: 8, bottom: 8, left: 6, right: 6 };

/** A board item narrowed to what the footer shows; the active item is always kept, not just the latest launch. */
export function chatNote(item: BoardItem): FooterNote {
  return {
    projectId: item.projectId,
    itemId: item.id,
    title: item.title,
    status: item.status,
    workType: item.workType ?? null,
    ...(item.origin ? { origin: item.origin } : {}),
    ...(item.lastActor ? { lastActor: item.lastActor } : {}),
  };
}

/** Formats the concise status pill label for either a Space-level or task-linked design. */
export function formatDesignPill(
  status: Pick<DesignStatus, "lifecycleState" | "activeBaseline" | "workingVersion" | "needsDevSync"> | null,
  count = 1,
): string | null {
  if (!status) return null;
  const label = status.needsDevSync
    ? t("boot.designPillNeedsSync")
    : status.lifecycleState === "delivered"
      ? t("boot.designPillDelivered")
      : status.lifecycleState === "implementing"
        ? t("boot.designPillImplementing")
        : status.lifecycleState === "revising"
          ? t("boot.designPillRevising", { version: status.workingVersion ?? "" })
          : status.lifecycleState === "in_review"
            ? t("boot.designPillInReview")
            : status.lifecycleState === "approved"
              ? t("boot.designPillApproved", { version: status.activeBaseline ?? status.workingVersion ?? "" })
              : status.lifecycleState === "drafting"
                ? t("boot.designPillDraft")
                : t("boot.designLabel");
  return count > 1 ? `${label} · ${count}` : label;
}

export interface DesignPillProps {
  theme: PluginTheme;
  label: string;
  compact: boolean;
  variant: "space" | "bound";
  onPress(): void;
}

export function DesignPill({ theme, label, compact, variant, onPress }: DesignPillProps) {
  const { colors } = theme;
  const accentText = toneColor(theme, "accent", "text");
  const accentMark = toneColor(theme, "accent", "mark");

  if (variant === "space") {
    return (
      <Pressable
        testID="space-design-pill"
        accessibilityRole="button"
        accessibilityLabel={label}
        onPress={onPress}
        hitSlop={FOOTER_HIT_SLOP}
        style={state => {
          const { pressed, hovered } = hoverable(state);
          return {
            flexDirection: "row",
            alignItems: "center",
            flexShrink: 0,
            gap: space.xs,
            minHeight: control.sm - 2,
            maxWidth: "100%",
            paddingHorizontal: space.sm,
            borderRadius: radius.full,
            borderWidth: hairline,
            borderColor: colors.border,
            backgroundColor: pressed || hovered ? colors.surface2 : colors.surface1,
          };
        }}
      >
        <Icon name="Palette" size={iconSize.sm} color={accentMark} />
        <Text
          numberOfLines={isWeb() ? undefined : 1}
          style={{ ...clampedPillLabel(compact ? 160 : 220), fontSize: fontSize.meta, fontWeight: "500", color: accentText }}
        >
          {label}
        </Text>
      </Pressable>
    );
  }

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      hitSlop={FOOTER_HIT_SLOP}
      onPress={onPress}
      style={({ pressed }) => ({
        flexShrink: 0,
        maxWidth: compact ? 132 : 200,
        flexDirection: "row",
        alignItems: "center",
        gap: space.xs,
        paddingHorizontal: space.sm - 1,
        paddingVertical: 2,
        borderRadius: radius.full,
        borderWidth: hairline,
        borderColor: colors.border,
        backgroundColor: colors.surface2,
        opacity: pressed ? 0.7 : 1,
      })}
    >
      <Icon name="Palette" size={iconSize.sm} color={accentMark} />
      <Text
        numberOfLines={isWeb() ? undefined : 1}
        style={{ ...clampedPillLabel(compact ? 104 : 168), fontSize: fontSize.meta, fontWeight: "600", color: accentText }}
      >
        {label}
      </Text>
    </Pressable>
  );
}
