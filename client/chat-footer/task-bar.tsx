import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, ScrollView } from "@getpaseo/plugin/client/ui";
import { QueryClientContext, QueryClientProvider } from "@tanstack/react-query";
import { useContext, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { Pressable, Text, TextInput, View } from "react-native";
import { t } from "../../shared/text";
import { NO_WRAP_LABEL, hoverable, toneColor } from "../kit";
import { statusColorToken, statusLabel } from "../primitives/task-status";
import { disposePluginQueryClient, getPluginQueryClient } from "../queries/keys";
import { getRuntimeSlots, peekRuntimeSlots } from "../runtime-slots";
import { control, fontSize, hairline, iconSize, radius, space } from "../tokens";
import { DesignPill, FOOTER_TIGHT_HIT_SLOP, TYPE_LABEL, type FooterNote } from "./design-pill";

// Single-owner coordination for Space-level (agentId-less) dialogs so multiple mounted tabs in the same Space
// never render overlapping DesignDialog overlays simultaneously. Stored in the shared cross-chunk runtime slots.
const emitOwnerChange = () => {
  const slots = getRuntimeSlots();
  slots.ownerVersion += 1;
  for (const listener of [...slots.ownerListeners]) listener();
};
const subscribeOwner = (listener: () => void) => {
  const slots = getRuntimeSlots();
  slots.ownerListeners.add(listener);
  return () => {
    peekRuntimeSlots()?.ownerListeners.delete(listener);
  };
};
const getOwnerVersion = () => getRuntimeSlots().ownerVersion;

function registerWorkspaceFooter(workspaceId: string, token: symbol): () => void {
  const slots = getRuntimeSlots();
  const list = slots.workspaceFooters.get(workspaceId) ?? [];
  slots.workspaceFooters.set(workspaceId, [...list.filter(item => item !== token), token]);
  return () => {
    const currentSlots = peekRuntimeSlots();
    if (!currentSlots) return;
    const current = currentSlots.workspaceFooters.get(workspaceId);
    if (current) {
      const remaining = current.filter(item => item !== token);
      if (remaining.length) currentSlots.workspaceFooters.set(workspaceId, remaining);
      else currentSlots.workspaceFooters.delete(workspaceId);
    }
    if (currentSlots.spaceDialogOwner?.token === token) {
      currentSlots.spaceDialogOwner = null;
      emitOwnerChange();
    }
  };
}

function claimSpaceLevelDialog(seq: number, workspaceId: string, token: symbol): void {
  const slots = getRuntimeSlots();
  if (slots.spaceDialogOwner && slots.spaceDialogOwner.seq === seq) return;
  const list = slots.workspaceFooters.get(workspaceId);
  if (list && list.length > 0 && list[list.length - 1] !== token) return;
  slots.spaceDialogOwner = { seq, token };
  emitOwnerChange();
}

/** Releases the shared plugin QueryClient and dialog ownership state on plugin unload. */
export function disposeDialogQueryClient(): void {
  disposePluginQueryClient();
  const slots = peekRuntimeSlots();
  if (slots) {
    slots.spaceDialogOwner = null;
    slots.workspaceFooters.clear();
  }
}

/** Coordinates single-owner rendering for Space-level dialogs across multiple tabs in the same workspace. */
export function useSpaceDialogOwnership<T extends { seq: number; agentId?: string }>(
  agentId: string,
  workspaceId: string | null,
  rawDialog: T | null,
): T | null {
  const [ownerToken] = useState(() => Symbol(`chat-footer:${agentId}`));
  const ownerSnap = useSyncExternalStore(subscribeOwner, getOwnerVersion, getOwnerVersion);
  useEffect(() => (workspaceId ? registerWorkspaceFooter(workspaceId, ownerToken) : undefined), [workspaceId, ownerToken]);
  useEffect(() => () => {
    const slots = peekRuntimeSlots();
    if (slots?.spaceDialogOwner?.token === ownerToken) {
      slots.spaceDialogOwner = null;
      emitOwnerChange();
    }
  }, [ownerToken]);

  const isSpaceLevelDialog = Boolean(rawDialog && !rawDialog.agentId && workspaceId);
  useEffect(() => {
    if (isSpaceLevelDialog && rawDialog && workspaceId) {
      claimSpaceLevelDialog(rawDialog.seq, workspaceId, ownerToken);
      return;
    }
    const slots = peekRuntimeSlots();
    if (!rawDialog && slots?.spaceDialogOwner?.token === ownerToken) {
      slots.spaceDialogOwner = null;
      emitOwnerChange();
    }
  }, [isSpaceLevelDialog, rawDialog, workspaceId, ownerToken, ownerSnap]);

  if (isSpaceLevelDialog && rawDialog) {
    const owner = getRuntimeSlots().spaceDialogOwner;
    return owner !== null && owner.seq === rawDialog.seq && owner.token === ownerToken
      ? rawDialog
      : null;
  }
  return rawDialog;
}

/** Reuses the ancestor QueryClient when present; otherwise shares the single plugin-level QueryClient (`getPluginQueryClient()`). */
export function DialogQueryBoundary({ children }: { children: ReactNode }) {
  const parent = useContext(QueryClientContext);
  return parent ? <>{children}</> : <QueryClientProvider client={getPluginQueryClient()}>{children}</QueryClientProvider>;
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
          hitSlop={FOOTER_TIGHT_HIT_SLOP}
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
  notes: readonly FooterNote[];
  designPill: string | null;
  onOpenTask(target: FooterNote): void;
  onSelectNote(itemId: string): void;
  onOpenDesign(): void;
  onQuickCreateSubtask?(title: string): Promise<void> | void;
}

/**
 * Bound 1-line Backlinks bar (task pill -> centered TaskDialog + inline multi-task switcher panel, design pill & inline subtask creator).
 * In compact mode (390px), secondary type/status labels hide so the title always keeps >= 55% width.
 */
export function BoundTaskBar({
  theme,
  compact,
  activeNote,
  notes,
  designPill,
  onOpenTask,
  onSelectNote,
  onOpenDesign,
  onQuickCreateSubtask,
}: BoundTaskBarProps) {
  const { colors } = theme;
  const accentText = toneColor(theme, "accent", "text");
  const accentSoft = toneColor(theme, "accent", "soft");
  const type = activeNote.workType ?? "requirement";
  const typeColor = type === "bug" ? toneColor(theme, "warning", "text") : type === "chore" ? colors.foregroundMuted : toneColor(theme, "info", "text");
  const statusDotColor = statusColorToken(activeNote.status, theme);
  const extraNotesCount = Math.max(0, notes.length - 1);
  const activeIndex = Math.max(0, notes.findIndex(item => item.itemId === activeNote.itemId));
  const [switcherOpen, setSwitcherOpen] = useState(false);
  const [addingSubtask, setAddingSubtask] = useState(false);
  const [subtaskTitle, setSubtaskTitle] = useState("");
  const [subtaskBusy, setSubtaskBusy] = useState(false);
  const [subtaskError, setSubtaskError] = useState<string | null>(null);
  const submittingRef = useRef(false);
  const subtaskInputRef = useRef<TextInput | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    setAddingSubtask(false);
    setSubtaskTitle("");
    setSubtaskError(null);
    setSwitcherOpen(false);
  }, [activeNote.itemId]);

  useEffect(() => {
    if (notes.length < 2 && switcherOpen) setSwitcherOpen(false);
  }, [notes.length, switcherOpen]);

  const closeSubtaskInput = () => {
    if (submittingRef.current || subtaskBusy) return;
    setAddingSubtask(false);
    setSubtaskTitle("");
    setSubtaskError(null);
  };

  const submitSubtask = async () => {
    const trimmed = subtaskTitle.trim();
    if (!trimmed || submittingRef.current || subtaskBusy || !onQuickCreateSubtask) return;
    submittingRef.current = true;
    setSubtaskBusy(true);
    setSubtaskError(null);
    try {
      await onQuickCreateSubtask(trimmed);
      if (!mountedRef.current) return;
      setSubtaskTitle("");
      subtaskInputRef.current?.focus?.();
    } catch (err) {
      if (mountedRef.current) {
        setSubtaskError(err instanceof Error && err.message ? err.message : t("board.operationFailed"));
      }
    } finally {
      submittingRef.current = false;
      if (mountedRef.current) setSubtaskBusy(false);
    }
  };

  return (
    <View style={{ gap: space.xs }}>
      {switcherOpen && notes.length > 1 ? (
        <View
          testID="chat-footer-task-switcher-panel"
          style={{
            borderRadius: radius.md,
            borderWidth: hairline,
            borderColor: colors.border,
            backgroundColor: colors.surface1,
            overflow: "hidden",
          }}
        >
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: space.xs,
              paddingHorizontal: space.sm,
              paddingVertical: space.xs + 1,
              borderBottomWidth: hairline,
              borderBottomColor: colors.border,
              backgroundColor: colors.surface0,
            }}
          >
            <Icon name="Layers" size={iconSize.sm} color={colors.foregroundMuted} />
            <Text style={{ ...NO_WRAP_LABEL, fontSize: fontSize.meta, fontWeight: "600", color: colors.foreground }}>
              {t("boot.subtaskSwitchHint")}
            </Text>
            <Text
              testID="chat-footer-task-switcher-counter"
              style={{
                ...NO_WRAP_LABEL,
                fontSize: fontSize.meta,
                fontWeight: "600",
                color: accentText,
                fontVariant: ["tabular-nums"],
              }}
            >
              {`${activeIndex + 1}/${notes.length}`}
            </Text>
            <View style={{ flex: 1 }} />
            <Pressable
              testID="chat-footer-task-switcher-close"
              accessibilityRole="button"
              accessibilityLabel={t("spacePanelUi.close")}
              hitSlop={FOOTER_TIGHT_HIT_SLOP}
              onPress={() => setSwitcherOpen(false)}
              style={({ pressed }) => ({
                paddingHorizontal: space.xs,
                paddingVertical: 2,
                borderRadius: radius.sm,
                opacity: pressed ? 0.65 : 1,
              })}
            >
              <Icon name="X" size={iconSize.sm} color={colors.foregroundMuted} />
            </Pressable>
          </View>
          <ScrollView
            style={{ maxHeight: compact ? 180 : 220 }}
            keyboardShouldPersistTaps="handled"
            contentContainerStyle={{ padding: space.xs, gap: 2 }}
          >
            {notes.map(item => {
              const selected = item.itemId === activeNote.itemId;
              const dotColor = statusColorToken(item.status, theme);
              return (
                <Pressable
                  key={item.itemId}
                  testID={`chat-footer-task-option-${item.itemId}`}
                  accessibilityRole="button"
                  accessibilityLabel={item.title}
                  accessibilityState={{ selected }}
                  onPress={() => {
                    onSelectNote(item.itemId);
                    setSwitcherOpen(false);
                  }}
                  style={state => {
                    const { pressed, hovered } = hoverable(state);
                    return {
                      flexDirection: "row",
                      alignItems: "center",
                      gap: space.xs + 2,
                      minHeight: compact ? control.compactSm : control.sm,
                      paddingHorizontal: space.sm,
                      paddingVertical: space.xs,
                      borderRadius: radius.sm,
                      backgroundColor: selected ? accentSoft : pressed || hovered ? colors.surface2 : "transparent",
                    };
                  }}
                >
                  <View style={{ width: 7, height: 7, borderRadius: radius.full, backgroundColor: dotColor, flexShrink: 0 }} />
                  <Text
                    numberOfLines={1}
                    style={{
                      flex: 1,
                      minWidth: 0,
                      fontSize: fontSize.small,
                      fontWeight: selected ? "600" : "400",
                      color: selected ? accentText : colors.foreground,
                    }}
                  >
                    {item.title}
                  </Text>
                  <Text style={{ ...NO_WRAP_LABEL, fontSize: fontSize.meta, color: colors.foregroundMuted }}>
                    {statusLabel(item.status)}
                  </Text>
                  {selected ? <Icon name="Check" size={iconSize.sm} color={accentText} /> : null}
                </Pressable>
              );
            })}
          </ScrollView>
        </View>
      ) : null}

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
            accessibilityState={{ expanded: switcherOpen }}
            hitSlop={FOOTER_TIGHT_HIT_SLOP}
            onPress={() => {
              setSwitcherOpen(open => {
                const next = !open;
                if (next && !submittingRef.current && !subtaskBusy) {
                  setAddingSubtask(false);
                  setSubtaskTitle("");
                  setSubtaskError(null);
                }
                return next;
              });
            }}
            style={({ pressed }) => ({
              flexShrink: 0,
              paddingHorizontal: space.xs + 2,
              paddingVertical: 2,
              borderRadius: radius.full,
              borderWidth: hairline,
              borderColor: switcherOpen ? colors.accent : colors.border,
              backgroundColor: switcherOpen ? accentSoft : colors.surface2,
              opacity: pressed ? 0.7 : 1,
            })}
          >
            <Text style={{ ...NO_WRAP_LABEL, fontSize: fontSize.meta, fontWeight: "600", color: accentText, fontVariant: ["tabular-nums"] }}>
              {t("boot.chatFooterMoreTasks", { count: extraNotesCount })}
            </Text>
          </Pressable>
        ) : null}

        {designPill ? <DesignPill theme={theme} label={designPill} compact={compact} variant="bound" onPress={onOpenDesign} /> : null}

        {onQuickCreateSubtask ? (
          <Pressable
            testID="chat-footer-add-subtask"
            accessibilityRole="button"
            accessibilityLabel={t("boot.chatFooterAddSubtask")}
            hitSlop={FOOTER_TIGHT_HIT_SLOP}
            onPress={() => {
              if (addingSubtask) {
                closeSubtaskInput();
              } else {
                setSwitcherOpen(false);
                setSubtaskError(null);
                setAddingSubtask(true);
              }
            }}
            style={state => {
              const { pressed, hovered } = hoverable(state);
              return {
                flexDirection: "row",
                alignItems: "center",
                flexShrink: 0,
                gap: space.xxs + 1,
                paddingHorizontal: space.xs + 2,
                paddingVertical: 2,
                borderRadius: radius.full,
                borderWidth: hairline,
                borderColor: addingSubtask ? colors.accent : colors.border,
                backgroundColor: pressed || hovered || addingSubtask ? colors.surface2 : "transparent",
              };
            }}
          >
            <Icon name="Plus" size={iconSize.sm} color={addingSubtask ? accentText : colors.foregroundMuted} />
            {!compact ? (
              <Text style={{ ...NO_WRAP_LABEL, fontSize: fontSize.meta, fontWeight: "500", color: addingSubtask ? accentText : colors.foregroundMuted }}>
                {t("boot.chatFooterAddSubtask")}
              </Text>
            ) : null}
          </Pressable>
        ) : null}
      </View>

      {addingSubtask ? (
        <View
          testID="chat-footer-subtask-bar"
          style={{
            gap: space.xs,
            paddingHorizontal: space.sm,
            paddingVertical: space.xs + 1,
            borderRadius: radius.md,
            borderWidth: hairline,
            borderColor: colors.accent,
            backgroundColor: colors.surface1,
          }}
        >
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
            <Icon name="CornerDownRight" size={iconSize.sm} color={accentText} />
            <Text
              testID="chat-footer-subtask-parent-hint"
              numberOfLines={1}
              style={{ flex: 1, minWidth: 0, fontSize: fontSize.meta, fontWeight: "500", color: colors.foregroundMuted }}
            >
              {t("boot.subtaskParentHint", { title: activeNote.title })}
            </Text>
          </View>
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: space.xs + 2,
              minHeight: compact ? control.compactSm : control.sm,
            }}
          >
            <TextInput
              ref={subtaskInputRef}
              testID="chat-footer-subtask-input"
              value={subtaskTitle}
              onChangeText={value => {
                setSubtaskTitle(value);
                if (subtaskError) setSubtaskError(null);
              }}
              placeholder={t("boot.chatFooterSubtaskPlaceholder")}
              placeholderTextColor={colors.foregroundMuted}
              accessibilityLabel={t("boot.chatFooterSubtaskPlaceholder")}
              autoFocus
              editable={!subtaskBusy}
              returnKeyType="done"
              onSubmitEditing={() => { void submitSubtask(); }}
              onKeyPress={event => {
                const key = (event as { nativeEvent?: { key?: string } })?.nativeEvent?.key;
                if (key === "Escape") closeSubtaskInput();
              }}
              style={{
                flex: 1,
                minWidth: 0,
                minHeight: compact ? control.compactSm : control.sm,
                fontSize: 16,
                color: colors.foreground,
                paddingHorizontal: space.xs,
                paddingVertical: 2,
              }}
            />
            <Pressable
              testID="chat-footer-subtask-submit"
              accessibilityRole="button"
              accessibilityLabel={t("detail.subtaskInlineSubmit")}
              disabled={subtaskBusy || !subtaskTitle.trim()}
              hitSlop={FOOTER_TIGHT_HIT_SLOP}
              onPress={() => { void submitSubtask(); }}
              style={({ pressed }) => ({
                flexShrink: 0,
                paddingHorizontal: space.sm,
                paddingVertical: space.xs,
                borderRadius: radius.sm,
                backgroundColor: colors.accent,
                opacity: subtaskBusy || !subtaskTitle.trim() ? 0.45 : pressed ? 0.75 : 1,
              })}
            >
              <Text style={{ ...NO_WRAP_LABEL, fontSize: fontSize.meta, fontWeight: "600", color: colors.accentForeground }}>
                {t("detail.subtaskInlineSubmit")}
              </Text>
            </Pressable>
            <Pressable
              testID="chat-footer-subtask-cancel"
              accessibilityRole="button"
              accessibilityLabel={t("board.cancel")}
              disabled={subtaskBusy}
              hitSlop={FOOTER_TIGHT_HIT_SLOP}
              onPress={closeSubtaskInput}
              style={({ pressed }) => ({
                flexShrink: 0,
                paddingHorizontal: space.xs + 2,
                paddingVertical: space.xs,
                borderRadius: radius.sm,
                opacity: pressed ? 0.65 : 1,
              })}
            >
              <Text style={{ ...NO_WRAP_LABEL, fontSize: fontSize.meta, color: colors.foregroundMuted }}>
                {t("board.cancel")}
              </Text>
            </Pressable>
          </View>
        </View>
      ) : null}

      {subtaskError ? (
        <Text testID="chat-footer-subtask-error" style={{ fontSize: fontSize.meta, color: colors.statusDanger ?? colors.foregroundMuted, paddingHorizontal: space.xs }}>
          {subtaskError}
        </Text>
      ) : null}
    </View>
  );
}
