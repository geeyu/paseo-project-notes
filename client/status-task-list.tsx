import type { PluginTheme } from "@getpaseo/plugin";
import { FlatList } from "@getpaseo/plugin/client/ui";
import { memo, useCallback, useMemo } from "react";
import { Text, View } from "react-native";
import type { BoardItem, BoardProject, TaskStatus } from "../shared/board";
import type { DesignStatus } from "../shared/launch";
import { t } from "../shared/text";
import type { WorkTreeRollup } from "../shared/tree";
import {
  Button,
  IconButton,
  NO_WRAP_LABEL,
  Spacer,
  fontSize,
  hairline,
  radius,
  space,
  toneColor,
  withAlpha,
} from "./kit";
import type { LaunchLinks } from "./launch-ui";
import { StatusGlyph } from "./primitives/task-status";
import { NoteCard, STATUS_LABELS, STATUS_TONES, itemKey, statusColor, statusText, type NoteActions } from "./ui";

const ColumnCardSeparator = () => <View style={{ height: 10 }} />;
const MobileCardSeparator = () => <View style={{ height: space.sm }} />;
const COLUMN_LIST_CONTENT_STYLE = { paddingBottom: space.xl };
const MOBILE_LIST_CONTENT_STYLE = { padding: space.sm, paddingBottom: space.xl, flexGrow: 1 };

export function statusWashOf(theme: PluginTheme, dark: boolean, status: TaskStatus, strength: number) {
  return status === "todo" || status === "inbox"
    ? theme.colors.surface2
    : withAlpha(statusColor(theme, status), (dark ? 1 : 0.65) * strength);
}

export interface StatusTaskListProps {
  /** `"column"` for wide Kanban lanes; `"page"` for swipeable compact mobile status pages. */
  variant: "column" | "page";
  /** Required when `variant === "page"`. */
  pagerWidth?: number;
  theme: PluginTheme;
  dark: boolean;
  status: TaskStatus;
  items: BoardItem[];
  canCreate?: boolean;
  showPool: boolean;
  asProject: (item: BoardItem) => BoardProject;
  pendingKey: string | null;
  busyKeys?: ReadonlySet<string>;
  actions: NoteActions;
  launches: LaunchLinks | undefined;
  compact: boolean;
  designs: Readonly<Record<string, DesignStatus | null | undefined>>;
  onOpenDesign: (itemId: string, artboardId?: string | null, slug?: string | null) => void;
  workRollups: ReadonlyMap<string, WorkTreeRollup>;
  boardFlatMode: boolean;
  parentTitles: ReadonlyMap<string, string>;
  selectedIds: ReadonlySet<string> | null;
  activePeekKey: string | null;
  activeFocusKey: string | null;
  keyboardFocusKey: string | null;
  onSelect: (id: string) => void;
  onMore: (item: BoardItem) => void;
  onCreate: (status: TaskStatus) => void;
}

/**
 * Unified virtualized task list for a single status lane — replaces duplicate `BoardColumn` and `MobileStatusPage`.
 */
export const StatusTaskList = memo(function StatusTaskList({
  variant,
  pagerWidth = 0,
  theme,
  dark,
  status,
  items,
  canCreate = true,
  showPool,
  asProject,
  pendingKey,
  busyKeys,
  actions,
  launches,
  compact,
  designs,
  onOpenDesign,
  workRollups,
  boardFlatMode,
  parentTitles,
  selectedIds,
  activePeekKey,
  activeFocusKey,
  keyboardFocusKey,
  onSelect,
  onMore,
  onCreate,
}: StatusTaskListProps) {
  const { colors } = theme;
  const isColumn = variant === "column";
  const neutral = status === "todo";
  const tone = STATUS_TONES[status];

  const handleCreate = useCallback(() => onCreate(status), [onCreate, status]);

  const renderItem = useCallback(({ item }: { item: BoardItem }) => {
    const key = itemKey(item);
    const isKeyboardFocused = selectedIds === null && activePeekKey === null && keyboardFocusKey === key;
    const isSelected = selectedIds !== null ? selectedIds.has(item.id) : activeFocusKey === key;
    const busy = pendingKey === key || Boolean(busyKeys?.has(item.id));
    const node = (
      <NoteCard
        theme={theme}
        item={item}
        project={showPool ? asProject(item) : null}
        busy={busy}
        actions={actions}
        launches={launches}
        compact={compact}
        design={designs[item.id] ?? null}
        onOpenDesign={onOpenDesign}
        rollup={workRollups.get(item.id) ?? null}
        parentTitle={boardFlatMode && item.parentId ? parentTitles.get(item.parentId) ?? null : null}
        selectable={selectedIds !== null}
        selected={isSelected}
        onSelect={onSelect}
        onMore={onMore}
      />
    );
    if (!isKeyboardFocused) return node;
    return (
      <View
        testID={`keyboard-focus-${item.id}`}
        style={{
          borderRadius: radius.lg + 2,
          borderWidth: 2,
          borderColor: withAlpha(colors.accent, 0.55),
          padding: 1,
        }}
      >
        {node}
      </View>
    );
  }, [
    theme,
    colors.accent,
    showPool,
    asProject,
    pendingKey,
    busyKeys,
    actions,
    launches,
    compact,
    designs,
    onOpenDesign,
    workRollups,
    boardFlatMode,
    parentTitles,
    selectedIds,
    activePeekKey,
    activeFocusKey,
    keyboardFocusKey,
    onSelect,
    onMore,
  ]);

  const listEmpty = useMemo(() => (
    isColumn ? (
      <View style={{ minHeight: 84, alignItems: "center", justifyContent: "center", borderRadius: radius.md, borderWidth: 1, borderStyle: "dashed", borderColor: toneColor(theme, tone, "line") }}>
        <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small }}>{t("board.none")}</Text>
      </View>
    ) : (
      <View style={{ flexGrow: 1, minHeight: 120, alignItems: "center", justifyContent: "center", gap: space.sm, borderRadius: radius.md, borderWidth: 1, borderStyle: "dashed", borderColor: toneColor(theme, tone, "line") }}>
        <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small }}>{t("board.none")}</Text>
        <Button theme={theme} label={t("board.createStatusTask", { status: STATUS_LABELS[status] })} icon="Plus" size="sm" onPress={handleCreate} />
      </View>
    )
  ), [isColumn, theme, tone, status, colors.foregroundMuted, handleCreate]);

  const listNode = (
    <FlatList
      data={items}
      keyExtractor={itemKey}
      initialNumToRender={10}
      maxToRenderPerBatch={10}
      windowSize={5}
      nestedScrollEnabled={!isColumn}
      style={{ flex: 1 }}
      contentContainerStyle={isColumn ? COLUMN_LIST_CONTENT_STYLE : MOBILE_LIST_CONTENT_STYLE}
      ItemSeparatorComponent={isColumn ? ColumnCardSeparator : MobileCardSeparator}
      renderItem={renderItem}
      ListEmptyComponent={listEmpty}
    />
  );

  if (isColumn) {
    const laneBg = neutral ? (dark ? withAlpha(colors.surface1, 0.68) : colors.surface1) : statusWashOf(theme, dark, status, dark ? 0.08 : 0.068);
    const laneBorder = neutral ? withAlpha(colors.border, 0.85) : withAlpha(statusColor(theme, status), dark ? 0.24 : 0.2);
    const countBg = neutral ? colors.surface2 : toneColor(theme, tone, "soft");

    return (
      <View style={{
        flex: 1, minWidth: 0, minHeight: 0, borderRadius: radius.lg, borderWidth: hairline,
        borderColor: laneBorder, backgroundColor: laneBg, paddingTop: space.sm, paddingHorizontal: space.sm,
      }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 7, minHeight: 34, paddingHorizontal: space.xs, marginBottom: space.sm }}>
          <StatusGlyph theme={theme} status={status} size={14} />
          <Text style={{ ...NO_WRAP_LABEL, color: statusText(theme, status), fontSize: fontSize.small, fontWeight: "600" }}>{STATUS_LABELS[status]}</Text>
          <View style={{ flexShrink: 0, minWidth: 22, paddingHorizontal: 7, paddingVertical: 1, borderRadius: radius.full, backgroundColor: countBg, alignItems: "center" }}>
            <Text style={{ ...NO_WRAP_LABEL, color: neutral ? colors.foregroundMuted : statusText(theme, status), fontSize: fontSize.meta, fontWeight: "600", fontVariant: ["tabular-nums"] }}>{items.length}</Text>
          </View>
          <Spacer />
          <IconButton theme={theme} icon="Plus" size="sm" label={t("board.createStatusTask", { status: STATUS_LABELS[status] })} disabled={!canCreate} onPress={handleCreate} />
        </View>
        {listNode}
      </View>
    );
  }

  return (
    <View style={{ width: pagerWidth, flexGrow: 1, minHeight: 0, paddingHorizontal: space.sm, paddingTop: space.xxs, paddingBottom: space.sm }}>
      <View style={{
        flex: 1, minHeight: 0, borderRadius: radius.lg, borderWidth: hairline,
        borderColor: neutral ? colors.border : withAlpha(statusColor(theme, status), dark ? 0.28 : 0.22),
        backgroundColor: statusWashOf(theme, dark, status, dark ? 0.07 : 0.04), overflow: "hidden",
      }}>
        {listNode}
      </View>
    </View>
  );
});
