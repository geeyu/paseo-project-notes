import type { PluginTheme } from "@getpaseo/plugin";
import { FlatList, Icon, Modal, TextInput } from "@getpaseo/plugin/client/ui";
import { useEffect, useRef, useState, type MutableRefObject } from "react";
import { Platform, Pressable, Text, View, type TextInput as NativeTextInput } from "react-native";
import type { BoardItem } from "../shared/board";
import { effectiveItemPoolId } from "../shared/display-labels";
import type { Pool } from "../shared/taxonomy";
import { t } from "../shared/text";
import type { WorkTreeRollup } from "../shared/tree";
import {
  Button,
  EmptyState,
  IconButton,
  clampedPillLabel,
  control,
  fontSize,
  hairline,
  hoverable,
  iconSize,
  isDarkTheme,
  radius,
  relativeTime,
  space,
  toneColor,
} from "./kit";
import { ReparentPicker } from "./primitives/reparent-picker";
import { StatusGlyph } from "./primitives/task-status";
import { RollupPill, ScopeMark, excerpt, itemKey } from "./ui";

/** Moves one or several tasks to a pool (or removes them to Unassigned); pressing a choice commits at once. */
export function MoveDialog({ theme, open, count, pools, onClose, onMove }: {
  theme: PluginTheme; open: boolean; count: number; pools: readonly Pool[]; onClose(): void;
  onMove(poolId: string | null): void;
}) {
  const { colors } = theme;
  return <Modal title={t("library.moveTo", { count })} open={open} onOpenChange={value => { if (!value) onClose(); }}>
    <Modal.Content contentContainerStyle={{ padding: space.lg, gap: space.sm }}>
      <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small }}>{t("library.moveHint")}</Text>
      <Pressable key="__unassigned__" testID="move-to-unassigned" accessibilityRole="button" accessibilityLabel={t("boot.moveToUnassigned")} onPress={() => onMove(null)}
        style={({ pressed }) => ({ width: "100%", alignSelf: "stretch", minHeight: 44, flexDirection: "row", alignItems: "center", gap: space.sm, paddingHorizontal: space.sm, borderRadius: radius.sm, backgroundColor: pressed ? colors.surface2 : colors.surface1 })}>
        <Icon name="Inbox" size={15} color={colors.foregroundMuted} />
        <Text style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.body, textAlign: "left" }}>{t("boot.moveToUnassigned")}</Text>
      </Pressable>
      {pools.map(pool => <Pressable key={pool.id} accessibilityRole="button" accessibilityLabel={pool.name} onPress={() => onMove(pool.id)}
        style={({ pressed }) => ({ width: "100%", alignSelf: "stretch", minHeight: 44, justifyContent: "center", paddingHorizontal: space.sm, borderRadius: radius.sm, backgroundColor: pressed ? colors.surface2 : colors.surface1 })}>
        <Text style={{ color: colors.foreground, fontSize: fontSize.body, textAlign: "left" }}>{pool.name}</Text>
      </Pressable>)}
      <Button theme={theme} label={t("board.cancel")} onPress={onClose} />
    </Modal.Content>
  </Modal>;
}

export interface InboxViewProps {
  theme: PluginTheme;
  items: readonly BoardItem[];
  allWorkItems: readonly BoardItem[];
  pools: readonly Pool[];
  selectedKey: string | null;
  busyKey: string | null;
  capturing: boolean;
  compact: boolean;
  asProject: (item: BoardItem) => { id: string; name: string; path: string };
  workRollups: ReadonlyMap<string, WorkTreeRollup>;
  selectable: boolean;
  selectedIds: ReadonlySet<string> | null;
  onToggleSelect: (id: string) => void;
  focusCaptureRef: MutableRefObject<(() => void) | null>;
  onCapture: (title: string) => Promise<boolean>;
  onOpen: (item: BoardItem) => void;
  onMoveToTodo: (item: BoardItem) => void;
  onStartNow: (item: BoardItem) => void;
  onToDesign: (item: BoardItem) => void;
  onChangePool: (item: BoardItem, poolId: string | null) => Promise<boolean> | void;
  onAttachParent: (item: BoardItem, nextParentId: string | null) => Promise<boolean> | void;
  onMore: (item: BoardItem) => void;
  /** Notifies the parent workbench when an internal Inbox picker/dialog opens or closes so global shortcuts stay muted. */
  onOverlayOpenChange?: (open: boolean) => void;
}

/**
 * Supercharged Inbox triage view:
 * - Instant Enter capture bar (focused by `n` shortcut, `fontSize: 16`)
 * - Inline Project selector pill + "Attach under parent" (`ReparentPicker` -> auto `inbox -> todo`)
 * - Batch multi-select support
 */
export function InboxView({
  theme,
  items,
  allWorkItems,
  pools,
  selectedKey,
  busyKey,
  capturing,
  compact,
  asProject,
  workRollups,
  selectable,
  selectedIds,
  onToggleSelect,
  focusCaptureRef,
  onCapture,
  onOpen,
  onMoveToTodo,
  onStartNow,
  onToDesign,
  onChangePool,
  onAttachParent,
  onMore,
  onOverlayOpenChange,
}: InboxViewProps) {
  const { colors } = theme;
  const dark = isDarkTheme(theme);
  const [draft, setDraft] = useState("");
  const [poolPickerItem, setPoolPickerItem] = useState<BoardItem | null>(null);
  const [parentPickerItem, setParentPickerItem] = useState<BoardItem | null>(null);
  const inputRef = useRef<NativeTextInput>(null);
  const poolPickerOpen = poolPickerItem !== null && (pools.length > 0 || effectiveItemPoolId(poolPickerItem) !== null);
  const internalOverlayOpen = poolPickerOpen || parentPickerItem !== null;

  useEffect(() => {
    onOverlayOpenChange?.(internalOverlayOpen);
    return () => { onOverlayOpenChange?.(false); };
  }, [internalOverlayOpen, onOverlayOpenChange]);

  useEffect(() => {
    focusCaptureRef.current = () => { inputRef.current?.focus(); };
    return () => { focusCaptureRef.current = null; };
  }, [focusCaptureRef]);

  const submit = async () => {
    const text = draft.trim();
    if (!text || capturing) return;
    const ok = await onCapture(text);
    if (ok) setDraft("");
  };

  return (
    <View testID="inbox-view" style={{ flex: 1, minHeight: 0 }}>
      {/* Zero-burden instant capture bar (`n` focuses this input when Inbox view is active) */}
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: space.sm,
          paddingHorizontal: space.md,
          paddingVertical: space.sm,
          borderBottomWidth: hairline,
          borderBottomColor: colors.border,
          backgroundColor: colors.surface1,
        }}
      >
        <Icon name="Inbox" size={16} color={toneColor(theme, "accent", "mark")} />
        <TextInput
          ref={inputRef}
          testID="inbox-quick-input"
          accessibilityLabel={t("inboxView.capturePlaceholder")}
          value={draft}
          onChangeText={setDraft}
          placeholder={t("inboxView.capturePlaceholder")}
          placeholderTextColor={colors.foregroundMuted}
          maxLength={160}
          editable={!capturing}
          returnKeyType="done"
          onSubmitEditing={() => void submit()}
          style={{
            flex: 1,
            minWidth: 0,
            minHeight: compact ? control.compactMd : control.md,
            paddingHorizontal: space.md,
            paddingVertical: space.xs + 2,
            borderRadius: radius.md,
            borderWidth: hairline,
            borderColor: colors.border,
            backgroundColor: colors.surface0,
            color: colors.foreground,
            fontSize: 16,
          }}
        />
        <Button
          theme={theme}
          testID="inbox-quick-submit"
          label={t("inboxView.captureAction")}
          icon="Plus"
          variant="primary"
          size="sm"
          compact={compact}
          busy={capturing}
          disabled={!draft.trim()}
          onPress={() => void submit()}
        />
      </View>

      {items.length === 0 ? (
        <View style={{ flex: 1, justifyContent: "center", padding: space.lg }}>
          <EmptyState
            theme={theme}
            icon="Inbox"
            tone="accent"
            title={t("inboxView.emptyTitle")}
            message={t("inboxView.emptyHint")}
          />
        </View>
      ) : (
        <FlatList
          data={items as BoardItem[]}
          keyExtractor={itemKey}
          initialNumToRender={12}
          maxToRenderPerBatch={12}
          windowSize={5}
          style={{ flex: 1 }}
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={{
            padding: space.md,
            gap: space.sm,
            paddingBottom: compact ? 84 : space.xxl,
          }}
          ListHeaderComponent={
            <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "500", paddingBottom: space.xs }}>
              {t("inboxView.countHint", { count: items.length })}
            </Text>
          }
          renderItem={({ item }) => {
            const key = itemKey(item);
            const checked = Boolean(selectedIds?.has(item.id));
            const selected = selectable ? checked : selectedKey === key;
            const busy = busyKey === key;
            const preview = excerpt(item.body);
            const rollup = workRollups.get(item.id) ?? null;
            const project = asProject(item);
            return (
              <View
                testID={`inbox-card-${item.id}`}
                style={{
                  borderRadius: radius.lg,
                  borderWidth: hairline,
                  borderColor: selected ? toneColor(theme, "accent", "line") : colors.border,
                  backgroundColor: selected ? toneColor(theme, "accent", "soft") : dark ? colors.surface1 : colors.surface0,
                  overflow: "hidden",
                  opacity: busy ? 0.65 : 1,
                }}
              >
                <View
                  style={{
                    flexDirection: "row",
                    alignItems: "flex-start",
                    gap: space.sm,
                    padding: space.md,
                  }}
                >
                  {selectable ? (
                    <Pressable
                      testID={`inbox-select-${item.id}`}
                      accessibilityRole="checkbox"
                      accessibilityState={{ checked }}
                      accessibilityLabel={t("ui.selectTitle", { title: item.title })}
                      onPress={() => onToggleSelect(item.id)}
                      hitSlop={8}
                      style={{ width: 24, height: 24, flexShrink: 0, alignItems: "center", justifyContent: "center", marginTop: 1 }}
                    >
                      <View
                        style={{
                          width: 18,
                          height: 18,
                          borderRadius: radius.sm,
                          borderWidth: 1.5,
                          borderColor: checked ? toneColor(theme, "info", "mark") : colors.border,
                          backgroundColor: checked ? toneColor(theme, "info", "mark") : "transparent",
                          alignItems: "center",
                          justifyContent: "center",
                        }}
                      >
                        {checked ? <Icon name="Check" size={iconSize.sm} color={colors.surface0} /> : null}
                      </View>
                    </Pressable>
                  ) : null}

                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={item.title}
                    onPress={() => (selectable ? onToggleSelect(item.id) : onOpen(item))}
                    style={({ pressed }) => ({
                      flex: 1,
                      minWidth: 0,
                      flexDirection: "row",
                      alignItems: "flex-start",
                      gap: space.sm,
                      borderRadius: radius.sm,
                      backgroundColor: pressed ? colors.surface2 : "transparent",
                    })}
                  >
                    {!selectable ? (
                      <View style={{ paddingTop: 2, flexShrink: 0 }}>
                        <StatusGlyph theme={theme} status="inbox" size={16} />
                      </View>
                    ) : null}
                    <View style={{ flex: 1, minWidth: 0, gap: 4 }}>
                      <Text numberOfLines={2} style={{ flexShrink: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.body, fontWeight: "600", lineHeight: 20 }}>
                        {item.title}
                      </Text>
                      {preview ? (
                        <Text numberOfLines={2} style={{ flexShrink: 1, minWidth: 0, color: colors.foregroundMuted, fontSize: fontSize.small, lineHeight: 19 }}>
                          {preview}
                        </Text>
                      ) : null}
                      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.xs + 2 }}>
                        {rollup && rollup.totalDescendants > 0 ? <RollupPill theme={theme} rollup={rollup} compact={compact} /> : null}
                        <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>
                          {relativeTime(item.updatedAt)}
                        </Text>
                      </View>
                    </View>
                  </Pressable>
                  {!selectable ? (
                    <IconButton theme={theme} icon="Ellipsis" size="sm" compact={compact} label={t("ui.moreTitle", { title: item.title })} onPress={() => onMore(item)} />
                  ) : null}
                </View>

                {/* Triage bar: inline Project selector pill + Attach under parent + 1-tap actions (zero nested Pressables) */}
                {!selectable ? (
                  <View
                    style={{
                      flexDirection: "row",
                      flexWrap: "wrap",
                      alignItems: "center",
                      gap: space.xs + 2,
                      paddingHorizontal: space.md,
                      paddingVertical: space.xs + 2,
                      borderTopWidth: hairline,
                      borderTopColor: colors.border,
                      backgroundColor: colors.surface1,
                    }}
                  >
                    {pools.length > 0 || effectiveItemPoolId(item) !== null ? (
                      <Pressable
                        testID={`inbox-project-${item.id}`}
                        accessibilityRole="button"
                        accessibilityLabel={t("inboxView.pickProjectTitle", { name: project.name })}
                        disabled={busy}
                        onPress={() => setPoolPickerItem(item)}
                        hitSlop={compact ? { top: 6, bottom: 6, left: 4, right: 4 } : 4}
                        style={state => ({
                          flexDirection: "row",
                          alignItems: "center",
                          flexShrink: 0,
                          gap: 4,
                          minHeight: compact ? control.compactSm : control.sm,
                          maxWidth: "100%",
                          paddingHorizontal: 9,
                          borderRadius: radius.full,
                          borderWidth: hairline,
                          borderColor: colors.border,
                          backgroundColor: hoverable(state).pressed || hoverable(state).hovered ? colors.surface2 : colors.surface0,
                          opacity: busy ? 0.5 : 1,
                        })}
                      >
                        <ScopeMark theme={theme} project={project} size={13} />
                        <Text numberOfLines={Platform?.OS === "web" ? undefined : 1} style={{ ...clampedPillLabel(160), color: colors.foreground, fontSize: fontSize.meta, fontWeight: "500" }}>
                          {project.name}
                        </Text>
                        <Icon name="ChevronDown" size={iconSize.sm} color={colors.foregroundMuted} />
                      </Pressable>
                    ) : null}

                    <Button
                      theme={theme}
                      testID={`inbox-attach-parent-${item.id}`}
                      label={t("inboxView.attachParent")}
                      icon="CornerDownRight"
                      size="sm"
                      compact={compact}
                      variant="secondary"
                      disabled={busy}
                      onPress={() => setParentPickerItem(item)}
                    />
                    <Button
                      theme={theme}
                      testID={`inbox-to-todo-${item.id}`}
                      label={t("inboxView.moveToTodo")}
                      icon="CheckSquare"
                      size="sm"
                      compact={compact}
                      variant="primary"
                      disabled={busy}
                      onPress={() => onMoveToTodo(item)}
                    />
                    <Button
                      theme={theme}
                      testID={`inbox-start-now-${item.id}`}
                      label={t("inboxView.startNow")}
                      icon="Play"
                      size="sm"
                      compact={compact}
                      variant="secondary"
                      disabled={busy}
                      onPress={() => onStartNow(item)}
                    />
                    <Button
                      theme={theme}
                      testID={`inbox-to-design-${item.id}`}
                      label={t("inboxView.toDesign")}
                      icon="Palette"
                      size="sm"
                      compact={compact}
                      variant="ghost"
                      disabled={busy}
                      onPress={() => onToDesign(item)}
                    />
                  </View>
                ) : null}
              </View>
            );
          }}
        />
      )}

      <MoveDialog
        theme={theme}
        open={poolPickerOpen}
        count={1}
        pools={pools}
        onClose={() => setPoolPickerItem(null)}
        onMove={poolId => {
          const target = poolPickerItem;
          setPoolPickerItem(null);
          if (target) void onChangePool(target, poolId);
        }}
      />

      {parentPickerItem ? (
        <ReparentPicker
          itemId={parentPickerItem.id}
          currentParentId={parentPickerItem.parentId ?? null}
          items={allWorkItems}
          pools={pools}
          theme={theme}
          open={true}
          busy={busyKey === itemKey(parentPickerItem)}
          onClose={() => setParentPickerItem(null)}
          onSelectParent={nextParentId => {
            const target = parentPickerItem;
            setParentPickerItem(null);
            void onAttachParent(target, nextParentId);
          }}
        />
      ) : null}
    </View>
  );
}
