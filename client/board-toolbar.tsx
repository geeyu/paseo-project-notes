import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, ScrollView, TextInput } from "@getpaseo/plugin/client/ui";
import type { MutableRefObject } from "react";
import { Pressable, Text, View, type TextInput as NativeTextInput } from "react-native";
import type { Pool } from "../shared/taxonomy";
import { t as translateKey } from "../shared/i18n";
import { t } from "../shared/text";
import type { BoardView } from "./board-controller";
import {
  Button,
  Chip,
  ChipBar,
  IconButton,
  NO_WRAP_LABEL,
  Segmented,
  Spacer,
  SyncStatus,
  Toolbar,
  aria,
  control,
  fontSize,
  hairline,
  hoverable,
  iconSize,
  radius,
  space,
  toneColor,
  useOwnedText,
} from "./kit";
import type { NotesFilters } from "./store";
import { KIND_ICONS, WORK_TYPES, WORK_TYPE_LABELS, WORK_TYPE_TONES } from "./ui";

export type PoolScopeStats = { pool: ReadonlyMap<string, number>; all: number };

export function viewLabelOf(value: BoardView): string {
  return value === "tree" ? t("board.viewTree")
    : value === "board" ? t("board.viewBoard")
    : value === "inbox" ? t("board.viewInbox")
    : value === "spaces" ? t("board.viewSpaces")
    : t("designLibrary.title");
}

export function viewIconOf(value: BoardView): string {
  return value === "tree" ? "ListTree"
    : value === "board" ? "Columns3"
    : value === "inbox" ? "Inbox"
    : value === "spaces" ? "Layers"
    : "LayoutGrid";
}

export function viewToneOf(value: BoardView) {
  return value === "designs" ? "green" as const
    : value === "inbox" ? "amber" as const
    : value === "spaces" ? "accent" as const
    : "blue" as const;
}

export interface BoardToolbarProps {
  theme: PluginTheme;
  compact: boolean;
  view: BoardView;
  isSpacesView: boolean;
  workCounts: { tasks: number; inbox: number };
  designCountForFilter: number;
  activeSpacesCount: number;
  promptCount: number;
  search: string;
  onChangeSearch: (value: string) => void;
  searchPlaceholder: string;
  searchInputRef?: MutableRefObject<{ focus?: () => void } | null>;
  syncState: "live" | "syncing" | "stale" | "error" | null;
  filterBarOpen: boolean;
  filterActive: boolean;
  hasCollapsedActiveBar: boolean;
  onToggleFilterBar: () => void;
  viewMenuOpen: boolean;
  onOpenViewMenu: () => void;
  onSwitchView: (next: BoardView) => void;
  onOpenPrompts: () => void;
  selectedActive: boolean;
  onToggleMultiselect: () => void;
  onOpenArchive: () => void;
  startingSpace: boolean;
  onStartSpace: () => void;
  createLabel: string;
  createDisabled: boolean;
  onCreate: () => void;
  onOpenMore: () => void;
  boardLayout?: boolean;
  onChangeBoardLayout?: (board: boolean) => void;
}

function ToolbarSearchField({
  theme,
  value,
  onChangeText,
  placeholder,
  inputRef,
}: {
  theme: PluginTheme;
  value: string;
  onChangeText: (value: string) => void;
  placeholder: string;
  inputRef?: MutableRefObject<{ focus?: () => void } | null>;
}) {
  const { colors } = theme;
  const { input, seed, generation, onType } = useOwnedText(value, onChangeText, false);
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs + 2, minHeight: control.md, paddingLeft: 10, paddingRight: value ? space.xxs : 10, borderRadius: radius.md, backgroundColor: colors.surface2, flexGrow: 1, flexShrink: 1, minWidth: 0 }}>
      <Icon name="Search" size={14} color={colors.foregroundMuted} />
      <TextInput
        key={generation}
        testID="board-search-input"
        ref={(node: NativeTextInput | null) => {
          (input as MutableRefObject<NativeTextInput | null>).current = node;
          if (inputRef) inputRef.current = node as unknown as { focus?: () => void } | null;
        }}
        accessibilityLabel={placeholder}
        defaultValue={seed}
        onChangeText={onType}
        placeholder={placeholder}
        placeholderTextColor={colors.foregroundMuted}
        autoCapitalize="none"
        autoCorrect={false}
        returnKeyType="search"
        style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: 16, paddingVertical: 6 }}
      />
      {value ? <IconButton theme={theme} icon="X" label={translateKey("kitUi.clearSearch")} size="sm" onPress={() => onChangeText("")} /> : null}
    </View>
  );
}

/**
 * Main workbench toolbar:
 * - Desktop: `flexWrap: "wrap"` two-group layout (view Segmented + SearchField on left, actions + primary CTA on right)
 *   so wide screens breathe on one line and medium screens wrap cleanly onto two balanced rows with zero label crushing.
 * - Mobile: full-label view switcher pill (`kind-switch`, never crushed to `⊞ . v`) + search + filter + more.
 */
export function BoardToolbar({
  theme,
  compact,
  view,
  isSpacesView,
  workCounts,
  designCountForFilter,
  activeSpacesCount,
  promptCount,
  search,
  onChangeSearch,
  searchPlaceholder,
  searchInputRef,
  syncState,
  filterBarOpen,
  filterActive,
  hasCollapsedActiveBar,
  onToggleFilterBar,
  viewMenuOpen,
  onOpenViewMenu,
  onSwitchView,
  onOpenPrompts,
  selectedActive,
  onToggleMultiselect,
  onOpenArchive,
  startingSpace,
  onStartSpace,
  createLabel,
  createDisabled,
  onCreate,
  onOpenMore,
  boardLayout,
  onChangeBoardLayout,
}: BoardToolbarProps) {
  const { colors } = theme;
  const searchField = <ToolbarSearchField theme={theme} value={search} onChangeText={onChangeSearch} placeholder={searchPlaceholder} inputRef={searchInputRef} />;
  const sync = syncState ? <SyncStatus theme={theme} state={syncState} label={syncState === "syncing" && !compact ? t("board.syncing") : undefined} /> : null;
  const filterEdge = compact ? control.compactMd : control.md;
  const filterSlop = compact
    ? { top: Math.max(6, Math.ceil((44 - filterEdge) / 2)), bottom: Math.max(6, Math.ceil((44 - filterEdge) / 2)), left: Math.max(6, Math.ceil((44 - filterEdge) / 2)), right: Math.max(6, Math.ceil((44 - filterEdge) / 2)) }
    : { top: 8, bottom: 8, left: 6, right: 6 };
  const filterButton = (
    <Pressable
      testID="filter-bar-toggle"
      accessibilityRole="button"
      accessibilityLabel={t("library.filters")}
      accessibilityState={{ selected: filterBarOpen || filterActive, expanded: filterBarOpen }}
      {...aria({ pressed: filterBarOpen || filterActive, expanded: filterBarOpen })}
      onPress={onToggleFilterBar}
      hitSlop={filterSlop}
      style={state => {
        const { pressed, hovered } = hoverable(state);
        return {
          width: filterEdge,
          height: filterEdge,
          flexShrink: 0,
          alignItems: "center",
          justifyContent: "center",
          borderRadius: radius.md,
          borderWidth: filterActive ? hairline : 0,
          borderColor: filterActive ? toneColor(theme, "info", "line") : "transparent",
          backgroundColor: filterActive
            ? toneColor(theme, "info", "soft")
            : filterBarOpen
              ? colors.surface2
              : hovered || pressed
                ? colors.surface1
                : "transparent",
          opacity: pressed ? 0.8 : 1,
        };
      }}
    >
      <Icon
        name="Filter"
        size={iconSize.lg}
        color={filterActive ? toneColor(theme, "info", "mark") : filterBarOpen ? colors.foreground : colors.foregroundMuted}
      />
      {filterActive ? (
        <View
          testID="filter-bar-badge"
          style={{
            position: "absolute",
            top: 5,
            right: 5,
            width: 7,
            height: 7,
            borderRadius: 4,
            backgroundColor: toneColor(theme, "info", "mark"),
            borderWidth: 1.5,
            borderColor: colors.surface0,
          }}
        />
      ) : null}
    </Pressable>
  );
  const moreButton = <IconButton theme={theme} icon="Ellipsis" compact={compact} label={t("board.more")} onPress={onOpenMore} />;
  const toolbarBorder = isSpacesView || (!filterBarOpen && !hasCollapsedActiveBar);

  if (compact) {
    const viewSwitchButton = (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t("boardShell.viewLabel")}
        accessibilityState={{ expanded: viewMenuOpen }}
        testID="kind-switch"
        onPress={onOpenViewMenu}
        hitSlop={{ top: 6, bottom: 6, left: 4, right: 4 }}
        style={state => {
          const { pressed, hovered } = hoverable(state);
          return {
            flexDirection: "row",
            alignItems: "center",
            flexShrink: 0,
            gap: space.xs,
            minHeight: control.compactMd,
            paddingHorizontal: space.sm,
            borderRadius: radius.md,
            borderWidth: hairline,
            borderColor: hovered ? colors.foregroundMuted : colors.border,
            backgroundColor: pressed || hovered ? colors.surface2 : colors.surface1,
          };
        }}
      >
        <Icon name={viewIconOf(view)} size={iconSize.md} color={toneColor(theme, viewToneOf(view), "mark")} />
        <Text style={{ ...NO_WRAP_LABEL, color: colors.foreground, fontSize: fontSize.small, fontWeight: "600" }}>
          {viewLabelOf(view)}
        </Text>
        <Icon name="ChevronDown" size={iconSize.sm} color={colors.foregroundMuted} />
      </Pressable>
    );

    return (
      <Toolbar theme={theme} border={toolbarBorder}>
        {viewSwitchButton}
        {isSpacesView ? <Spacer /> : <View style={{ flex: 1, minWidth: 0 }}>{searchField}</View>}
        {sync}
        {isSpacesView ? null : filterButton}
        {moreButton}
      </Toolbar>
    );
  }

  const multiViewSegmented = (
    <Segmented
      theme={theme}
      size="sm"
      compact={false}
      value={view}
      accessibilityLabel={t("boardShell.viewLabel")}
      options={[
        { value: "tree", label: t("board.viewTree"), icon: "ListTree" },
        { value: "board", label: t("board.viewBoard"), icon: "Columns3", count: workCounts.tasks },
        { value: "inbox", label: t("board.viewInbox"), icon: "Inbox", count: workCounts.inbox },
        { value: "designs", label: t("designLibrary.title"), icon: "LayoutGrid", count: designCountForFilter },
        { value: "spaces", label: t("board.viewSpaces"), icon: "Layers", count: activeSpacesCount > 0 ? activeSpacesCount : undefined },
      ]}
      onChange={onSwitchView}
    />
  );

  const promptLibraryButton = (
    <Pressable
      testID="prompt-library-button"
      accessibilityRole="button"
      accessibilityLabel={t("boot.promptsTitle")}
      onPress={onOpenPrompts}
      style={state => {
        const { pressed, hovered } = hoverable(state);
        return {
          flexDirection: "row",
          alignItems: "center",
          flexShrink: 0,
          gap: 5,
          minHeight: control.md,
          paddingHorizontal: space.sm + 2,
          borderRadius: radius.md,
          borderWidth: hairline,
          borderColor: hovered ? toneColor(theme, "violet", "line") : colors.border,
          backgroundColor: pressed || hovered ? toneColor(theme, "violet", "soft") : colors.surface1,
        };
      }}
    >
      <Icon name={KIND_ICONS.prompt} size={iconSize.md} color={toneColor(theme, "violet", "mark")} />
      <Text style={{ ...NO_WRAP_LABEL, color: colors.foreground, fontSize: fontSize.small, fontWeight: "500" }}>
        {t("boot.promptsTitle")}
      </Text>
      <Text style={{ ...NO_WRAP_LABEL, color: toneColor(theme, "violet", "text"), fontSize: fontSize.meta, fontWeight: "600", fontVariant: ["tabular-nums"] }}>
        {promptCount}
      </Text>
    </Pressable>
  );

  const startSpaceButton = view !== "designs" ? (
    <Button
      theme={theme}
      testID="instant-start-space"
      label={t("cockpit.instantStartSpace")}
      icon="TerminalSquare"
      size="md"
      variant={isSpacesView ? "primary" : "secondary"}
      busy={startingSpace}
      onPress={onStartSpace}
    />
  ) : null;

  const createButton = isSpacesView ? null : (
    <Button
      theme={theme}
      label={createLabel}
      icon="Plus"
      size="md"
      variant="primary"
      disabled={createDisabled}
      onPress={onCreate}
    />
  );

  const boardLayoutToggle = view === "board" && onChangeBoardLayout ? (
    <View
      testID="board-layout-toggle"
      accessibilityRole="tablist"
      accessibilityLabel={t("boardShell.viewLabel")}
      style={{
        flexDirection: "row",
        alignItems: "center",
        flexShrink: 0,
        padding: 2,
        gap: 2,
        minHeight: control.md,
        borderRadius: radius.md,
        backgroundColor: colors.surface2,
      }}
    >
      {([
        { value: true, icon: "Columns3", label: t("boardShell.viewBoard") },
        { value: false, icon: "List", label: t("boardShell.viewList") },
      ] as const).map(option => {
        const selected = Boolean(boardLayout) === option.value;
        return (
          <Pressable
            key={option.label}
            accessibilityRole="tab"
            accessibilityLabel={option.label}
            accessibilityState={{ selected }}
            aria-selected={selected}
            onPress={() => onChangeBoardLayout(option.value)}
            hitSlop={{ top: 6, bottom: 6, left: 2, right: 2 }}
            style={state => ({
              width: control.sm,
              height: control.sm,
              alignItems: "center",
              justifyContent: "center",
              borderRadius: radius.sm,
              backgroundColor: selected ? colors.surface0 : hoverable(state).hovered ? colors.surface1 : "transparent",
              borderWidth: selected ? hairline : 0,
              borderColor: colors.border,
            })}
          >
            <Icon name={option.icon} size={iconSize.md} color={selected ? colors.foreground : colors.foregroundMuted} />
          </Pressable>
        );
      })}
    </View>
  ) : null;

  return (
    <Toolbar
      theme={theme}
      border={toolbarBorder}
      style={{ flexWrap: "wrap", rowGap: space.xs + 2, columnGap: space.sm, justifyContent: "space-between" }}
    >
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.sm, flexGrow: 1, flexShrink: 1, minWidth: 0 }}>
        {multiViewSegmented}
        {isSpacesView ? null : (
          <View style={{ flexBasis: 200, flexGrow: 1, flexShrink: 1, minWidth: 150, maxWidth: 280 }}>
            {searchField}
          </View>
        )}
      </View>
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.xs + 2, flexShrink: 0, marginLeft: "auto" as never }}>
        {promptLibraryButton}
        {boardLayoutToggle}
        {isSpacesView ? null : filterButton}
        {view === "designs" || isSpacesView ? null : (
          <IconButton
            theme={theme}
            icon="CheckSquare"
            label={selectedActive ? t("library.cancelSelect") : t("library.select")}
            active={selectedActive}
            testID="toolbar-multiselect"
            onPress={onToggleMultiselect}
          />
        )}
        <IconButton theme={theme} icon="Archive" label={t("board.completed")} testID="toolbar-archive" onPress={onOpenArchive} />
        {sync}
        {startSpaceButton}
        {createButton}
        {moreButton}
      </View>
    </Toolbar>
  );
}

export interface BoardFilterBarProps {
  theme: PluginTheme;
  compact: boolean;
  open: boolean;
  view: BoardView;
  isSpacesView: boolean;
  pools: readonly Pool[];
  poolStats: PoolScopeStats;
  filters: Pick<NotesFilters, "poolId" | "workType" | "priority">;
  needsOnly: boolean;
  needsCount: number;
  filterActive: boolean;
  onSelectPool: (poolId: string | null) => void;
  onManagePools: () => void;
  onToggleNeedsOnly: () => void;
  onUpdateFilters: (patch: Partial<NotesFilters>) => void;
  onResetFilters: () => void;
  boardFlatMode?: boolean;
  onToggleBoardFlatMode?: () => void;
}

/** Collapsible filter strip: horizontally scrollable rows on phones, clean wrapped rows on desktop. */
export function BoardFilterBar({
  theme,
  compact,
  open,
  view,
  isSpacesView,
  pools,
  poolStats,
  filters,
  needsOnly,
  needsCount,
  filterActive,
  onSelectPool,
  onManagePools,
  onToggleNeedsOnly,
  onUpdateFilters,
  onResetFilters,
  boardFlatMode,
  onToggleBoardFlatMode,
}: BoardFilterBarProps) {
  if (!open || isSpacesView) return null;
  const { colors } = theme;
  const filterDivider = <View style={{ width: hairline, height: 16, flexShrink: 0, backgroundColor: colors.border, marginHorizontal: 2 }} />;
  const clearChip = <Chip theme={theme} compact={compact} label={t("filters.clearAll")} icon="X" onPress={onResetFilters} testID="quick-clear" />;
  const poolChips = (
    <>
      <Chip
        theme={theme}
        compact={compact}
        label={t("library.allProjects")}
        icon="Layers"
        count={poolStats.all}
        tone={filters.poolId === null ? "accent" : undefined}
        selected={filters.poolId === null}
        onPress={() => onSelectPool(null)}
        testID="filter-pool-all"
      />
      {pools.map(pool => {
        const selected = filters.poolId === pool.id;
        return (
          <Chip
            key={pool.id}
            theme={theme}
            compact={compact}
            label={pool.name}
            icon="Folder"
            count={poolStats.pool.get(pool.id) ?? 0}
            tone={selected ? "accent" : undefined}
            selected={selected}
            onPress={() => onSelectPool(selected ? null : pool.id)}
            testID={`filter-pool-${pool.id}`}
          />
        );
      })}
      <IconButton theme={theme} icon="Settings2" size="sm" compact={compact} label={t("library.manage")} testID="filter-manage-pools" onPress={onManagePools} />
    </>
  );

  const extraFilterChips = (view === "tree" || view === "board") ? (
    <>
      <Chip
        theme={theme}
        compact={compact}
        label={t("library.needsQuick")}
        count={needsCount}
        tone={needsCount > 0 ? "warning" : undefined}
        selected={needsOnly}
        onPress={onToggleNeedsOnly}
        testID="quick-needs"
      />
      {filterDivider}
      {WORK_TYPES.map(type => {
        const selected = filters.workType === type;
        return (
          <Chip
            key={type}
            theme={theme}
            compact={compact}
            label={WORK_TYPE_LABELS[type]}
            tone={WORK_TYPE_TONES[type]}
            selected={selected}
            onPress={() => onUpdateFilters({ workType: filters.workType === type ? "all" : type })}
            testID={`filter-worktype-${type}`}
          />
        );
      })}
      {filterDivider}
      <Chip
        theme={theme}
        compact={compact}
        label={t("ui.priority")}
        icon="Flag"
        tone="danger"
        selected={filters.priority === "high"}
        onPress={() => onUpdateFilters({ priority: filters.priority === "high" ? "all" : "high" })}
        testID="filter-priority-high"
      />
      {view === "board" && onToggleBoardFlatMode ? (
        <Chip
          theme={theme}
          compact={compact}
          label={t("board.boardModeFlat")}
          icon="ListTree"
          tone="accent"
          selected={Boolean(boardFlatMode)}
          onPress={onToggleBoardFlatMode}
          testID="filter-include-subtasks"
        />
      ) : null}
      {filterActive ? clearChip : null}
    </>
  ) : view === "inbox" ? (
    <>
      <Chip
        theme={theme}
        compact={compact}
        label={t("ui.priority")}
        icon="Flag"
        tone="danger"
        selected={filters.priority === "high"}
        onPress={() => onUpdateFilters({ priority: filters.priority === "high" ? "all" : "high" })}
        testID="filter-priority-high"
      />
      {filterActive ? clearChip : null}
    </>
  ) : null;

  if (compact) {
    return (
      <View testID="filter-bar" style={{ flexGrow: 0, flexShrink: 0, borderBottomWidth: hairline, borderBottomColor: colors.border, backgroundColor: colors.surface0 }}>
        <ScrollView
          testID="filter-pool-list"
          horizontal
          showsHorizontalScrollIndicator={false}
          keyboardShouldPersistTaps="handled"
          nestedScrollEnabled
          style={{ flexGrow: 0, flexShrink: 0 }}
          contentContainerStyle={{ flexDirection: "row", alignItems: "center", gap: space.xs + 2, paddingHorizontal: space.md, paddingTop: space.xs + 2, paddingBottom: view === "designs" ? space.xs + 2 : space.xxs }}
        >
          {poolChips}
          {view === "designs" && filterActive ? clearChip : null}
        </ScrollView>
        {view === "designs" ? null : (
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            keyboardShouldPersistTaps="handled"
            nestedScrollEnabled
            style={{ flexGrow: 0, flexShrink: 0 }}
            contentContainerStyle={{ flexDirection: "row", alignItems: "center", gap: space.xs + 2, paddingHorizontal: space.md, paddingTop: space.xxs, paddingBottom: space.xs + 2 }}
          >
            {extraFilterChips}
          </ScrollView>
        )}
      </View>
    );
  }

  return (
    <View testID="filter-bar" style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", columnGap: space.xs + 2, rowGap: space.xs + 2, paddingHorizontal: space.md, paddingVertical: space.xs + 2, borderBottomWidth: hairline, borderBottomColor: colors.border, backgroundColor: colors.surface0 }}>
      <View testID="filter-pool-list" style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.xs + 2 }}>
        {poolChips}
      </View>
      {view === "designs" ? (filterActive ? clearChip : null) : (
        <>
          {filterDivider}
          <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.xs + 2 }}>
            {extraFilterChips}
          </View>
        </>
      )}
    </View>
  );
}

/** Applied-filter tokens shown when the collapsible filter bar is hidden. */
export function BoardActiveFilterBar({
  theme,
  compact = false,
  visible,
  scopeActiveChip,
  activeFilters,
  onClearFilter,
  flatModeActive = false,
  onClearFlatMode,
  onResetAll,
}: {
  theme: PluginTheme;
  compact?: boolean;
  visible: boolean;
  scopeActiveChip: { key: string; label: string; onRemove: () => void } | null;
  activeFilters: readonly { key: string; label: string; clear: Partial<NotesFilters> }[];
  onClearFilter: (clear: Partial<NotesFilters>) => void;
  flatModeActive?: boolean;
  onClearFlatMode?: () => void;
  onResetAll: () => void;
}) {
  if (!visible) return null;
  return (
    <View testID="active-filter-bar" style={{ flexGrow: 0, flexShrink: 0 }}>
      <ChipBar theme={theme} border>
        {scopeActiveChip ? (
          <Chip key={scopeActiveChip.key} theme={theme} compact={compact} label={scopeActiveChip.label} selected onRemove={scopeActiveChip.onRemove} testID="active-filter-scope" />
        ) : null}
        {activeFilters.map(entry => (
          <Chip key={entry.key} theme={theme} compact={compact} label={entry.label} selected onRemove={() => onClearFilter(entry.clear)} testID={`active-filter-${entry.key}`} />
        ))}
        {flatModeActive && onClearFlatMode ? (
          <Chip key="flat-mode" theme={theme} compact={compact} label={t("board.boardModeFlat")} selected onRemove={onClearFlatMode} testID="active-filter-subtasks" />
        ) : null}
        <Chip theme={theme} compact={compact} label={t("filters.clearAll")} onPress={onResetAll} testID="quick-clear" />
      </ChipBar>
    </View>
  );
}

/** Legacy secondary mode bar (kept exported for compatibility; hidden on mobile). */
export function BoardModeSubBar({
  theme,
  compact,
  visible,
  boardFlatMode,
  onChangeFlatMode,
  boardLayout,
  onChangeBoardLayout,
}: {
  theme: PluginTheme;
  compact: boolean;
  visible: boolean;
  boardFlatMode: boolean;
  onChangeFlatMode: (flat: boolean) => void;
  boardLayout: boolean;
  onChangeBoardLayout: (board: boolean) => void;
}) {
  if (!visible || compact) return null;
  const { colors } = theme;
  return (
    <View
      testID="board-mode-bar"
      style={{
        flexDirection: "row",
        flexWrap: "wrap",
        alignItems: "center",
        gap: space.sm,
        paddingHorizontal: space.md,
        paddingVertical: space.xs + 1,
        borderBottomWidth: hairline,
        borderBottomColor: colors.border,
        backgroundColor: colors.surface0,
      }}
    >
      <Segmented
        theme={theme}
        size="sm"
        value={boardFlatMode ? "flat" : "top"}
        accessibilityLabel={t("board.boardHierarchyLabel")}
        onChange={value => onChangeFlatMode(value === "flat")}
        options={[
          { value: "top", label: t("board.boardModeTopOnly") },
          { value: "flat", label: t("board.boardModeFlat") },
        ]}
      />
      <Spacer />
      {!compact ? (
        <Segmented
          theme={theme}
          size="sm"
          value={boardLayout ? "board" : "list"}
          accessibilityLabel={t("boardShell.viewLabel")}
          onChange={value => onChangeBoardLayout(value === "board")}
          options={[
            { value: "board", label: t("boardShell.viewBoard") },
            { value: "list", label: t("boardShell.viewList") },
          ]}
        />
      ) : null}
    </View>
  );
}
