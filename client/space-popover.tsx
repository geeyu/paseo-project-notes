import * as paseoClient from "@getpaseo/plugin/client";
import type { PluginComposerPillPopoverProps } from "@getpaseo/plugin/client";
import { Icon, ScrollView, TextInput, copyText, useToast } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, Platform, Pressable, Text, View, useWindowDimensions } from "react-native";
import { reconcileNowRpc, watchWorkspaceStateSub } from "../shared/reconcile";
import {
  emptySpaceChecklist,
  spaceChecklistMutateRpc,
  spaceChecklistReadRpc,
  type ChecklistItem,
  type SpaceChecklistFile,
  type SpaceChecklistMutationOp,
} from "../shared/space-checklist";
import { t } from "../shared/text";
import type { NotesServices } from "./board-controller";
import { useI18n } from "./i18n-client";
import { Badge, Banner, Button, IconButton, fontSize, hairline, radius, space, toneColor, useOwnedText } from "./kit";

type SafeComposer = ReturnType<typeof paseoClient.useComposers>[number];

function safeClientExport<K extends keyof typeof paseoClient>(name: K): (typeof paseoClient)[K] | undefined {
  try {
    return paseoClient[name];
  } catch {
    return undefined;
  }
}

const rawUseSubscription = safeClientExport("useSubscription");
const rawUseComposers = safeClientExport("useComposers");
const rawUseWorkspaceLayout = safeClientExport("useWorkspaceLayout");

function useSafeWorkspaceSubscription(workspaceId: string, onEvent: () => void): void {
  const input = useMemo(() => ({ workspaceId }), [workspaceId]);
  const cbRef = useRef(onEvent);
  cbRef.current = onEvent;
  const stableEvent = useCallback(() => {
    cbRef.current();
  }, []);
  if (typeof rawUseSubscription === "function") {
    try {
      rawUseSubscription(watchWorkspaceStateSub, input, stableEvent);
    } catch {
      // Older hosts or unit test harnesses without a subscription provider degrade gracefully.
    }
  }
}

function useSafeComposers(selector: paseoClient.PluginComposerSelector): readonly SafeComposer[] {
  if (typeof rawUseComposers === "function") {
    try {
      return rawUseComposers(selector);
    } catch {
      return [];
    }
  }
  return [];
}

function useSafeWorkspaceLayout(workspaceId: string): paseoClient.PluginWorkspaceLayout | null {
  if (typeof rawUseWorkspaceLayout === "function") {
    try {
      return rawUseWorkspaceLayout(workspaceId);
    } catch {
      return null;
    }
  }
  return null;
}

export type SpaceQuickPopoverProps = PluginComposerPillPopoverProps & {
  services?: NotesServices;
  /** Opens the Space cockpit panel in a right-hand split pane when provided by the boot stub. */
  openSplit?: (workspaceId: string) => void;
};

/**
 * Lightweight popover anchored to the composer checklist pill.
 * Provides instant capture, 1-tap check-off with undo, quote-to-composer, promotion, and split-pane pinning.
 */
export function SpaceQuickPopover({
  theme,
  layout,
  workspaceId,
  agentId,
  close,
  openScreen,
  openSplit,
}: SpaceQuickPopoverProps) {
  useI18n({ full: true });
  const { colors } = theme;
  const baseFont = theme.fontSize?.base ?? fontSize.body;
  const inputFont = layout.compact || Platform.OS !== "web" ? Math.max(16, baseFont) : baseFont;
  const minTouch = layout.compact ? 44 : 32;
  const { width: winWidth, height: winHeight } = useWindowDimensions();

  const readChecklist = paseoClient.useRpc(spaceChecklistReadRpc);
  const mutateChecklist = paseoClient.useRpc(spaceChecklistMutateRpc);
  const reconcileNow = paseoClient.useRpc(reconcileNowRpc);
  const toast = useToast();
  const layoutHandle = useSafeWorkspaceLayout(workspaceId);
  const [summarizing, setSummarizing] = useState(false);

  const agentSelector = useMemo<paseoClient.PluginComposerSelector>(() => ({ agentId }), [agentId]);
  const focusedSelector = useMemo<paseoClient.PluginComposerSelector>(() => ({ focused: true }), []);
  const agentComposers = useSafeComposers(agentSelector);
  const focusedComposers = useSafeComposers(focusedSelector);

  const [file, setFile] = useState<SpaceChecklistFile | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [undoItem, setUndoItem] = useState<{ id: string } | null>(null);
  const undoTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (undoTimerRef.current) clearTimeout(undoTimerRef.current);
    };
  }, []);

  const load = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    try {
      const next = await readChecklist({ workspaceId });
      if (!mountedRef.current) return;
      setFile(next);
      setError(null);
    } catch (err) {
      if (!mountedRef.current) return;
      if (!silent) setError(err instanceof Error ? err.message : t("board.readFailed"));
    } finally {
      if (mountedRef.current) setLoading(false);
    }
  }, [readChecklist, workspaceId]);

  useEffect(() => {
    void load(false);
  }, [load]);

  useSafeWorkspaceSubscription(workspaceId, () => {
    void load(true);
  });

  const runMutation = useCallback(async (op: SpaceChecklistMutationOp, tag: string) => {
    setBusyId(tag);
    setError(null);
    try {
      const result = await mutateChecklist({ workspaceId, op });
      if (!mountedRef.current) return null;
      setFile(result.file);
      return result;
    } catch (err) {
      if (!mountedRef.current) return null;
      const msg = err instanceof Error ? err.message : t("board.operationFailed");
      setError(msg);
      return null;
    } finally {
      if (mountedRef.current) setBusyId(null);
    }
  }, [mutateChecklist, workspaceId]);

  const clearUndoTimer = () => {
    if (undoTimerRef.current) {
      clearTimeout(undoTimerRef.current);
      undoTimerRef.current = null;
    }
  };

  const handleAdd = useCallback(async () => {
    const text = draft.trim();
    if (!text || busyId) return;
    const result = await runMutation({ type: "add", text, source: "user" }, "add");
    if (result) setDraft("");
  }, [draft, busyId, runMutation]);

  const handleToggle = useCallback(async (item: ChecklistItem) => {
    if (busyId) return;
    const nextDone = !item.done;
    const result = await runMutation({ type: "toggle", id: item.id, done: nextDone }, `toggle:${item.id}`);
    if (result && nextDone) {
      clearUndoTimer();
      setUndoItem({ id: item.id });
      undoTimerRef.current = setTimeout(() => {
        if (mountedRef.current) setUndoItem(null);
      }, 4_000);
    } else if (result && !nextDone && undoItem?.id === item.id) {
      clearUndoTimer();
      setUndoItem(null);
    }
  }, [busyId, runMutation, undoItem]);

  const handleUndoCheck = useCallback(async () => {
    if (!undoItem || busyId) return;
    const targetId = undoItem.id;
    clearUndoTimer();
    setUndoItem(null);
    await runMutation({ type: "toggle", id: targetId, done: false }, `undo:${targetId}`);
  }, [undoItem, busyId, runMutation]);

  const handleQuote = useCallback((item: ChecklistItem) => {
    const composer = agentComposers[0] ?? focusedComposers[0];
    if (composer) {
      composer.insertText(item.text);
      void composer.focus().catch(() => {});
      close();
      return;
    }
    void copyText(item.text).then(
      () => toast.show(t("cockpit.quoteToComposer"), { variant: "info" }),
      () => undefined,
    );
  }, [agentComposers, focusedComposers, close, toast]);

  const handlePromote = useCallback(async (item: ChecklistItem) => {
    if (busyId) return;
    const result = await runMutation({ type: "promote_task", id: item.id }, `promote:${item.id}`);
    if (result?.promotedTaskId) {
      toast.show(t("boot.promoteDone"), { variant: "success" });
    }
  }, [busyId, runMutation, toast]);

  const handleSummarize = useCallback(async () => {
    if (summarizing) return;
    setSummarizing(true);
    setError(null);
    try {
      await reconcileNow({ scope: "workspace", workspaceId, agentId, dryRun: false });
      if (!mountedRef.current) return;
      toast.show(t("boot.summaryDone"), { variant: "success" });
      await load(true);
    } catch (err) {
      if (!mountedRef.current) return;
      setError(err instanceof Error ? err.message : t("board.operationFailed"));
    } finally {
      if (mountedRef.current) setSummarizing(false);
    }
  }, [summarizing, reconcileNow, workspaceId, agentId, toast, load]);

  const handlePinSplit = useCallback(() => {
    if (openSplit) {
      openSplit(workspaceId);
    } else {
      try {
        layoutHandle?.open({ panelId: "project-notes" }, { placement: { type: "beside" } });
      } catch {
        openScreen({ screenId: "notes" });
      }
    }
    close();
  }, [openSplit, workspaceId, layoutHandle, openScreen, close]);

  const activeFile = file ?? emptySpaceChecklist(workspaceId);
  const regularItems = useMemo(() => {
    const list = activeFile.items.filter(item => item.kind !== "suggested");
    return [...list.filter(item => !item.done), ...list.filter(item => item.done)];
  }, [activeFile.items]);
  const suggestedItems = useMemo(
    () => activeFile.items.filter(item => item.kind === "suggested" && !item.done),
    [activeFile.items],
  );
  const openCount = useMemo(() => regularItems.filter(item => !item.done).length, [regularItems]);
  const doneCount = regularItems.length - openCount;

  const owned = useOwnedText(draft, setDraft, false);

  const containerBounds = layout.compact
    ? { flex: 1, minHeight: 0, padding: 14, backgroundColor: colors.surface0 }
    : {
        flex: 1,
        minHeight: 0,
        width: Math.min(420, Math.max(320, winWidth - 32)),
        maxHeight: Math.max(320, Math.min(540, Math.round(winHeight * 0.72))),
        padding: 12,
        backgroundColor: colors.surface0,
      };

  return (
    <View style={[containerBounds, { gap: space.sm }]}>
      {/* Top header */}
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
        <Icon name="ListChecks" size={16} color={toneColor(theme, "accent", "mark")} />
        <Text numberOfLines={1} style={{ flex: 1, color: colors.foreground, fontSize: baseFont, fontWeight: "600" }}>
          {t("boot.checklistPillTitle")}
        </Text>
        {openCount > 0 ? <Badge theme={theme} label={String(openCount)} tone="accent" /> : null}
        <Button
          theme={theme}
          label={summarizing ? t("cockpit.summarizing") : t("cockpit.summarizeNow")}
          icon="Sparkles"
          size={layout.compact ? "md" : "sm"}
          tone="accent"
          busy={summarizing}
          disabled={summarizing}
          onPress={() => void handleSummarize()}
        />
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("cockpit.pinSplit")}
          onPress={handlePinSplit}
          hitSlop={6}
          style={({ pressed }) => ({
            flexDirection: "row",
            alignItems: "center",
            gap: 4,
            minHeight: minTouch,
            paddingHorizontal: space.sm,
            borderRadius: radius.md,
            backgroundColor: pressed ? colors.surface2 : colors.surface1,
            borderWidth: hairline,
            borderColor: colors.border,
          })}
        >
          <Icon name="PanelRight" size={14} color={colors.foregroundMuted} />
          <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: fontSize.meta, fontWeight: "500" }}>
            {t("cockpit.pinSplit")}
          </Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("cockpit.openFullscreen")}
          onPress={() => {
            openScreen({ screenId: "notes" });
            close();
          }}
          hitSlop={6}
          style={({ pressed }) => ({
            width: minTouch,
            height: minTouch,
            alignItems: "center",
            justifyContent: "center",
            borderRadius: radius.md,
            backgroundColor: pressed ? colors.surface2 : "transparent",
          })}
        >
          <Icon name="Maximize2" size={15} color={colors.foregroundMuted} />
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("cockpit.close")}
          onPress={close}
          hitSlop={6}
          style={({ pressed }) => ({
            width: minTouch,
            height: minTouch,
            alignItems: "center",
            justifyContent: "center",
            borderRadius: radius.md,
            backgroundColor: pressed ? colors.surface2 : "transparent",
          })}
        >
          <Icon name="X" size={16} color={colors.foregroundMuted} />
        </Pressable>
      </View>

      {/* Quick add single-line input */}
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
        <TextInput
          key={owned.generation}
          ref={owned.input}
          accessibilityLabel={t("cockpit.quickAddPlaceholder")}
          defaultValue={owned.seed}
          onChangeText={owned.onType}
          placeholder={t("cockpit.quickAddPlaceholder")}
          placeholderTextColor={colors.foregroundMuted}
          onSubmitEditing={() => void handleAdd()}
          maxLength={300}
          returnKeyType="done"
          blurOnSubmit={false}
          style={{
            flex: 1,
            minWidth: 0,
            minHeight: layout.compact ? 44 : 36,
            paddingHorizontal: space.sm + 2,
            borderRadius: radius.md,
            borderWidth: hairline,
            borderColor: colors.border,
            backgroundColor: colors.surface1,
            color: colors.foreground,
            fontSize: inputFont,
          }}
        />
        <Button
          theme={theme}
          label={t("cockpit.quickAddAction")}
          variant="primary"
          size={layout.compact ? "lg" : "md"}
          disabled={!draft.trim() || busyId !== null}
          busy={busyId === "add"}
          onPress={() => void handleAdd()}
        />
      </View>

      {/* Latest AI summary digest banner */}
      {activeFile.summaryDigest?.text ? (
        <View
          style={{
            flexDirection: "row",
            alignItems: "flex-start",
            gap: space.xs + 2,
            padding: space.sm,
            borderRadius: radius.md,
            backgroundColor: colors.surface1,
            borderWidth: hairline,
            borderColor: colors.border,
          }}
        >
          <Icon name="Sparkles" size={14} color={toneColor(theme, "accent", "mark")} />
          <Text numberOfLines={2} style={{ flex: 1, color: colors.foreground, fontSize: fontSize.small, lineHeight: 19 }}>
            {activeFile.summaryDigest.text}
          </Text>
        </View>
      ) : null}

      {error ? <Banner theme={theme} tone="danger" message={error} onDismiss={() => setError(null)} /> : null}

      {/* Scrollable checklist + AI suggested items */}
      <ScrollView
        style={{ flex: 1, minHeight: 0 }}
        contentContainerStyle={{ gap: space.xs + 2, paddingBottom: space.sm }}
        keyboardShouldPersistTaps="handled"
      >
        {loading && !file ? (
          <View style={{ paddingVertical: space.xl, alignItems: "center" }}>
            <ActivityIndicator color={colors.foregroundMuted} />
          </View>
        ) : regularItems.length === 0 && suggestedItems.length === 0 ? (
          <View style={{ paddingVertical: space.md, paddingHorizontal: space.sm, alignItems: "center", gap: space.sm }}>
            <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small, lineHeight: 20, textAlign: "center" }}>
              {t("cockpit.emptyChecklist")}
            </Text>
            <Button
              theme={theme}
              label={summarizing ? t("cockpit.summarizing") : t("cockpit.aiSummarizeAction")}
              icon="Sparkles"
              variant="primary"
              size={layout.compact ? "lg" : "md"}
              busy={summarizing}
              disabled={summarizing}
              onPress={() => void handleSummarize()}
            />
          </View>
        ) : (
          <>
            {regularItems.map(item => (
              <View
                key={item.id}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: space.xs,
                  paddingVertical: 4,
                  paddingRight: space.xs,
                  borderRadius: radius.md,
                  borderWidth: hairline,
                  borderColor: colors.border,
                  backgroundColor: item.done ? colors.surface1 : colors.surface0,
                  opacity: item.done ? 0.72 : 1,
                }}
              >
                <Pressable
                  accessibilityRole="checkbox"
                  accessibilityLabel={item.text}
                  accessibilityState={{ checked: item.done }}
                  disabled={busyId !== null}
                  onPress={() => void handleToggle(item)}
                  style={{
                    width: layout.compact ? 44 : 36,
                    minHeight: layout.compact ? 44 : 36,
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                >
                  <Icon
                    name={item.done ? "CheckSquare" : "Square"}
                    size={18}
                    color={item.done ? toneColor(theme, "success", "mark") : colors.foregroundMuted}
                  />
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={t("cockpit.quoteToComposer")}
                  onPress={() => handleQuote(item)}
                  style={{ flex: 1, minWidth: 0, paddingVertical: 6 }}
                >
                  <Text
                    numberOfLines={2}
                    style={{
                      color: item.done ? colors.foregroundMuted : colors.foreground,
                      fontSize: baseFont,
                      lineHeight: 20,
                      textDecorationLine: item.done ? "line-through" : "none",
                    }}
                  >
                    {item.text}
                  </Text>
                </Pressable>
                {item.promotedTaskId ? (
                  <Badge theme={theme} label={t("cockpit.promotedBadge")} tone="success" />
                ) : (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={t("cockpit.promoteAction")}
                    disabled={busyId !== null}
                    onPress={() => void handlePromote(item)}
                    hitSlop={6}
                    style={({ pressed }) => ({
                      minHeight: layout.compact ? 44 : 28,
                      paddingHorizontal: space.sm,
                      justifyContent: "center",
                      borderRadius: radius.sm,
                      backgroundColor: pressed ? colors.surface2 : toneColor(theme, "accent", "soft"),
                    })}
                  >
                    <Text style={{ color: toneColor(theme, "accent", "text"), fontSize: fontSize.meta, fontWeight: "500" }}>
                      {t("cockpit.promoteAction")}
                    </Text>
                  </Pressable>
                )}
                <IconButton
                  theme={theme}
                  icon="Trash2"
                  label={t("detail.delete")}
                  size="sm"
                  disabled={busyId !== null}
                  onPress={() => void runMutation({ type: "remove", id: item.id }, `rm:${item.id}`)}
                />
              </View>
            ))}

            {suggestedItems.length > 0 ? (
              <View
                style={{
                  marginTop: space.xs,
                  padding: space.sm,
                  gap: space.xs + 2,
                  borderRadius: radius.md,
                  borderWidth: 1,
                  borderStyle: "dashed",
                  borderColor: toneColor(theme, "warning", "line"),
                  backgroundColor: toneColor(theme, "warning", "soft"),
                }}
              >
                <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
                  <Icon name="Sparkles" size={14} color={toneColor(theme, "warning", "mark")} />
                  <Text style={{ color: colors.foreground, fontSize: fontSize.meta, fontWeight: "600" }}>
                    {t("cockpit.aiSuggestedTitle")}
                  </Text>
                </View>
                {suggestedItems.map(item => (
                  <View
                    key={item.id}
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      gap: space.xs,
                      padding: space.xs + 2,
                      borderRadius: radius.sm,
                      backgroundColor: colors.surface0,
                      borderWidth: hairline,
                      borderColor: colors.border,
                    }}
                  >
                    <Text numberOfLines={2} style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.small, lineHeight: 18 }}>
                      {item.text}
                    </Text>
                    <Button
                      theme={theme}
                      label={t("cockpit.acceptAction")}
                      size="sm"
                      tone="success"
                      disabled={busyId !== null}
                      onPress={() => void runMutation({ type: "accept", id: item.id }, `accept:${item.id}`)}
                    />
                    <Button
                      theme={theme}
                      label={t("cockpit.dismissAction")}
                      size="sm"
                      variant="ghost"
                      disabled={busyId !== null}
                      onPress={() => void runMutation({ type: "dismiss", id: item.id }, `dismiss:${item.id}`)}
                    />
                  </View>
                ))}
              </View>
            ) : null}
          </>
        )}
      </ScrollView>

      {/* Inline 4-second check-off undo bar */}
      {undoItem ? (
        <Banner
          theme={theme}
          tone="success"
          message={t("cockpit.checkedNotice")}
          action={{ label: t("cockpit.undoCheck"), onPress: () => void handleUndoCheck() }}
          onDismiss={() => {
            clearUndoTimer();
            setUndoItem(null);
          }}
        />
      ) : null}

      {/* Footer clear-done action */}
      {doneCount > 0 ? (
        <View style={{ flexDirection: "row", justifyContent: "flex-end", borderTopWidth: hairline, borderTopColor: colors.border, paddingTop: space.xs }}>
          <Button
            theme={theme}
            label={t("cockpit.clearDone")}
            icon="Trash2"
            size="sm"
            variant="ghost"
            disabled={busyId !== null}
            onPress={() => void runMutation({ type: "clear_done" }, "clear_done")}
          />
        </View>
      ) : null}
    </View>
  );
}
