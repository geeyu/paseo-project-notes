import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, Modal } from "@getpaseo/plugin/client/ui";
import type React from "react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { BoardItem } from "../../shared/board";
import { t as translateKey } from "../../shared/i18n";
import { buildWorkTree, collectDescendantIds, flattenWorkTree } from "../../shared/tree";
import { isWorkItem } from "../board-selectors";
import { Badge, SearchField, VirtualFlatList, control, fontSize, hairline, hoverable, iconSize, radius, space, toneColor } from "../kit";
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

interface ReparentCandidate {
  item: NoteItem;
  depth: number;
}

const candidateKeyExtractor = (entry: ReparentCandidate) => entry.item.id;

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
export function ReparentPicker(props: ReparentPickerProps): React.ReactElement | null {
  if (!props.open) return null;
  return <ReparentPickerContent {...props} />;
}

function ReparentPickerContent({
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
}: ReparentPickerProps): React.ReactElement {
  const [query, setQuery] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");

  useEffect(() => {
    setQuery("");
    setDebouncedQuery("");
  }, [itemId]);

  useEffect(() => {
    if (query === debouncedQuery) return;
    if (!query.trim()) {
      setDebouncedQuery("");
      return;
    }
    const timer = setTimeout(() => setDebouncedQuery(query), 150);
    return () => clearTimeout(timer);
  }, [query, debouncedQuery]);

  const poolNames = useMemo(
    () => new Map((pools ?? []).map(pool => [pool.id, pool.name])),
    [pools],
  );

  // Level 1: build cycle-free tree order once per (itemId, items).
  const flatCandidates = useMemo(
    () => collectReparentCandidates(itemId, items),
    [itemId, items],
  );

  // Level 2: lightweight keyword filter over prebuilt flat candidates.
  const candidates = useMemo(() => {
    const needle = debouncedQuery.trim().toLowerCase();
    if (!needle) return flatCandidates;
    return flatCandidates.filter(({ item }) => {
      if (item.title.toLowerCase().includes(needle)) return true;
      return Boolean(item.tags?.some(tag => tag.toLowerCase().includes(needle)));
    });
  }, [flatCandidates, debouncedQuery]);

  const { colors } = theme;
  const accentMark = toneColor(theme, "accent", "mark");

  const handlePick = useCallback((nextParentId: string | null) => {
    if (busy) return;
    if (nextParentId === currentParentId) {
      onClose();
      return;
    }
    void onSelectParent(nextParentId);
  }, [busy, currentParentId, onClose, onSelectParent]);

  const rowHeight = compact ? control.compactLg : 40;

  const listContentContainerStyle = useMemo(() => ({
    paddingHorizontal: space.lg,
    paddingBottom: space.lg,
    gap: space.xs,
  }), []);

  const renderCandidate = useCallback(({ item: { item, depth } }: { item: ReparentCandidate }) => {
    const selected = item.id === currentParentId;
    const indent = Math.min(depth, 5) * 14;
    const poolLabel = item.poolId ? poolNames.get(item.poolId) : null;
    return (
      <Pressable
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
  }, [accentMark, busy, colors.accent, colors.foreground, colors.surface1, colors.surface2, compact, currentParentId, handlePick, poolNames, rowHeight, theme]);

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

          {candidates.length === 0 ? (
            <View style={{ alignItems: "center", paddingHorizontal: space.lg, paddingVertical: space.lg, gap: space.xs }}>
              <Icon name="GitBranch" size={iconSize.lg} color={colors.foregroundMuted} />
              <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small }}>
                {translateKey("reparent.empty")}
              </Text>
            </View>
          ) : (
            <VirtualFlatList
              data={candidates}
              keyExtractor={candidateKeyExtractor}
              initialNumToRender={16}
              maxToRenderPerBatch={16}
              windowSize={5}
              keyboardShouldPersistTaps="handled"
              style={{ flex: 1, minHeight: 0 }}
              contentContainerStyle={listContentContainerStyle}
              renderItem={renderCandidate}
            />
          )}
        </View>
      </Modal.Content>
    </Modal>
  );
}
