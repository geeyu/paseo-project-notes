import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, Modal, ScrollView } from "@getpaseo/plugin/client/ui";
import type React from "react";
import { useEffect, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { BoardItem } from "../../shared/board";
import { t as translateKey } from "../../shared/i18n";
import { buildWorkTree, collectDescendantIds, flattenWorkTree } from "../../shared/tree";
import { isWorkItem } from "../board-selectors";
import { Badge, SearchField, control, fontSize, hairline, hoverable, iconSize, radius, space, toneColor } from "../kit";
import { StatusGlyph } from "./task-status";

export type NoteItem = BoardItem;

export interface ReparentPickerProps {
  itemId: string;
  currentParentId: string | null;
  items: readonly NoteItem[];
  pools?: readonly { id: string; name: string; color?: string }[];
  theme: PluginTheme;
  open: boolean;
  compact?: boolean;
  busy?: boolean;
  onClose: () => void;
  onSelectParent: (nextParentId: string | null) => void | Promise<void>;
}

/**
 * Computes cycle-free reparent candidates in tree order with visual depth.
 * Excludes `itemId`, ALL its descendants (`collectDescendantIds`), trashed items, and non-work items.
 */
export function collectReparentCandidates(
  itemId: string,
  items: readonly NoteItem[],
  query?: string,
): Array<{ item: NoteItem; depth: number }> {
  const excluded = collectDescendantIds(items, itemId);
  excluded.add(itemId);

  const eligible = items.filter(
    item => item.deletedAt === null && isWorkItem(item) && !excluded.has(item.id),
  );
  const flat = flattenWorkTree(buildWorkTree(eligible));
  const needle = (query ?? "").trim().toLowerCase();

  if (!needle) {
    return flat.map(node => ({ item: node.item, depth: node.depth }));
  }

  return flat
    .filter(node => {
      const title = node.item.title.toLowerCase();
      if (title.includes(needle)) return true;
      return Boolean(node.item.tags?.some(tag => tag.toLowerCase().includes(needle)));
    })
    .map(node => ({ item: node.item, depth: node.depth }));
}

/**
 * Pure React Native modal picker for changing a task's parent or promoting it to top level.
 * Uses `fontSize: 16` search input (prevents iOS Safari auto-zoom) and guarantees zero cycles.
 */
export function ReparentPicker({
  itemId,
  currentParentId,
  items,
  pools,
  theme,
  open,
  compact = false,
  busy = false,
  onClose,
  onSelectParent,
}: ReparentPickerProps): React.ReactElement | null {
  const [query, setQuery] = useState("");

  useEffect(() => {
    if (!open) setQuery("");
  }, [open, itemId]);

  const poolNames = useMemo(
    () => new Map((pools ?? []).map(pool => [pool.id, pool.name])),
    [pools],
  );

  const candidates = useMemo(
    () => (open ? collectReparentCandidates(itemId, items, query) : []),
    [open, itemId, items, query],
  );

  if (!open) return null;

  const { colors } = theme;
  const accentMark = toneColor(theme, "accent", "mark");

  const handlePick = (nextParentId: string | null) => {
    if (busy) return;
    if (nextParentId === currentParentId) {
      onClose();
      return;
    }
    void onSelectParent(nextParentId);
  };

  const rowHeight = compact ? control.compactLg : 40;

  return (
    <Modal
      open={open}
      title={translateKey("reparent.title")}
      onOpenChange={next => {
        if (!next && !busy) onClose();
      }}
    >
      <Modal.Content scrollable={false} contentContainerStyle={{ padding: 0, gap: 0 }}>
        <View style={{ flex: 1, minHeight: 0 }}>
          <View style={{ flexShrink: 0, padding: space.lg, paddingBottom: space.sm, gap: space.sm }}>
            <SearchField
              theme={theme}
              value={query}
              onChangeText={next => { if (!busy) setQuery(next); }}
              placeholder={translateKey("reparent.searchPlaceholder")}
              accessibilityLabel={translateKey("reparent.searchPlaceholder")}
              grow={false}
            />

            {currentParentId !== null ? (
              <Pressable
                testID="reparent-move-to-top"
                accessibilityRole="button"
                accessibilityLabel={translateKey("reparent.moveToTop")}
                disabled={busy}
                onPress={() => handlePick(null)}
                hitSlop={compact ? { top: 2, bottom: 2 } : undefined}
                style={state => {
                  const { pressed, hovered } = hoverable(state);
                  return {
                    flexDirection: "row",
                    alignItems: "center",
                    gap: space.sm,
                    minHeight: rowHeight,
                    paddingHorizontal: space.md,
                    borderRadius: radius.md,
                    borderWidth: hairline,
                    borderColor: toneColor(theme, "accent", "line"),
                    backgroundColor: pressed || hovered ? colors.surface2 : toneColor(theme, "accent", "soft"),
                    opacity: busy ? 0.55 : 1,
                  };
                }}
              >
                <Icon name="ArrowUpToLine" size={iconSize.md} color={accentMark} />
                <Text
                  numberOfLines={1}
                  style={{
                    flex: 1,
                    minWidth: 0,
                    color: toneColor(theme, "accent", "text"),
                    fontSize: fontSize.small,
                    fontWeight: "600",
                  }}
                >
                  {translateKey("reparent.moveToTop")}
                </Text>
              </Pressable>
            ) : null}
          </View>

          <ScrollView
            keyboardShouldPersistTaps="handled"
            style={{ flex: 1, minHeight: 0 }}
            contentContainerStyle={{ paddingHorizontal: space.lg, paddingBottom: space.lg, gap: space.xs }}
          >
            {candidates.length === 0 ? (
              <View style={{ alignItems: "center", paddingVertical: space.lg, gap: space.xs }}>
                <Icon name="GitBranch" size={iconSize.lg} color={colors.foregroundMuted} />
                <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small }}>
                  {translateKey("reparent.empty")}
                </Text>
              </View>
            ) : (
              candidates.map(({ item, depth }) => {
                const selected = item.id === currentParentId;
                const indent = Math.min(depth, 5) * 14;
                const poolLabel = item.poolId ? poolNames.get(item.poolId) : null;
                return (
                  <Pressable
                    key={item.id}
                    testID={`reparent-option-${item.id}`}
                    accessibilityRole="button"
                    accessibilityLabel={item.title}
                    accessibilityState={{ selected, disabled: busy }}
                    disabled={busy}
                    onPress={() => handlePick(item.id)}
                    hitSlop={compact ? { top: 2, bottom: 2 } : undefined}
                    style={state => {
                      const { pressed, hovered } = hoverable(state);
                      return {
                        flexDirection: "row",
                        alignItems: "center",
                        gap: space.sm,
                        minHeight: rowHeight,
                        paddingLeft: space.md + indent,
                        paddingRight: space.md,
                        paddingVertical: space.xs + 2,
                        borderRadius: radius.md,
                        borderWidth: selected ? hairline : 0,
                        borderColor: selected ? colors.accent : "transparent",
                        backgroundColor: selected
                          ? colors.surface2
                          : pressed || hovered
                            ? colors.surface1
                            : "transparent",
                        opacity: busy ? 0.55 : 1,
                      };
                    }}
                  >
                    <StatusGlyph status={item.status} theme={theme} size={iconSize.md} />
                    <Text
                      numberOfLines={1}
                      style={{
                        flex: 1,
                        minWidth: 0,
                        color: colors.foreground,
                        fontSize: fontSize.small,
                        fontWeight: selected ? "600" : "400",
                      }}
                    >
                      {item.title}
                    </Text>
                    {poolLabel ? <Badge theme={theme} label={poolLabel} tone="neutral" /> : null}
                    {selected ? <Icon name="Check" size={iconSize.md} color={accentMark} /> : null}
                  </Pressable>
                );
              })
            )}
          </ScrollView>
        </View>
      </Modal.Content>
    </Modal>
  );
}
