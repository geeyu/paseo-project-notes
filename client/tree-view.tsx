import type { PluginTheme } from "@getpaseo/plugin";
import { FlatList, Icon } from "@getpaseo/plugin/client/ui";
import { memo, useCallback, useEffect, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { BoardItem, TaskStatus } from "../shared/board";
import type { DesignStatus } from "../shared/launch";
import { workTypeOf } from "../shared/organize";
import { sanitizeUserFacingSummary } from "../shared/schema";
import type { SpacePanelSpace } from "../shared/spaces";
import type { Pool } from "../shared/taxonomy";
import { t } from "../shared/text";
import { buildWorkTree, flattenWorkTree, type WorkTreeNode } from "../shared/tree";
import { DesignLine } from "./design";
import { Button, Chip, EmptyState, IconButton, NO_WRAP_LABEL, Spacer, control, fontSize, hairline, hoverable, hue, iconSize, isDarkTheme, radius, space, toneColor, withAlpha } from "./kit";
import { LaunchChip, type LaunchLinks } from "./launch-ui";
import { webHoverProps } from "./platform/capabilities";
import { ReparentPicker } from "./primitives/reparent-picker";
import { cleanSummaryDisplay } from "./primitives/task-snapshot-card";
import { StatusGlyph, nextTaskStatus } from "./primitives/task-status";
import { notePagePill } from "./space-page-helpers";
import { AutoFlowUndoPill, GroupHeader, MARK_HUES, PagePill, RollupPill, ScopeMark, WorkTypeBadge, excerpt, itemKey, touch, type NoteActions } from "./ui";
import { useWorkbenchActions, useWorkbenchSelector } from "./workbench-state";

export interface WorkTreeViewProps {
  theme: PluginTheme;
  /** Host identifier used to persist collapse/grouping state in `WorkbenchStateStore`. */
  hostId?: string;
  items: readonly BoardItem[];
  /** Full item list for ReparentPicker so users can reparent across filtered subsets; defaults to `items`. */
  allItems?: readonly BoardItem[];
  pools: readonly Pool[];
  poolOf: (item: BoardItem) => string;
  poolLabel: (item: BoardItem) => string;
  allowGroupByPool: boolean;
  includeInbox?: boolean;
  onToggleIncludeInbox?: () => void;
  selectedKey?: string | null;
  busyKey?: string | null;
  compact: boolean;
  actions: NoteActions;
  launches?: LaunchLinks;
  designs?: Readonly<Record<string, DesignStatus | null | undefined>>;
  spaceOf?: (item: BoardItem) => SpacePanelSpace | undefined;
  onOpenDesign?: (itemId: string) => void;
  onOpenCreate: (status?: TaskStatus, options?: { poolId?: string | null }) => void;
  onCreateSubtask: (parent: BoardItem) => void;
  onPromote: (item: BoardItem) => void;
  onDemote: (item: BoardItem, orderedSiblingIds: readonly string[]) => void;
  onReparent?: (item: BoardItem, nextParentId: string | null) => Promise<boolean> | void;
  onMore?: (item: BoardItem) => void;
  selectable?: boolean;
  selectedIds?: ReadonlySet<string> | null;
  onToggleSelect?: (id: string) => void;
  /** Notifies the parent workbench when an internal Tree picker/dialog opens or closes so global shortcuts stay muted. */
  onOverlayOpenChange?: (open: boolean) => void;
}

type PagePillInfo = { stage: string; status: string; queuedPosition?: number };

type TreeNodeRowEntry = { kind: "node"; key: string; node: WorkTreeNode<BoardItem>; siblingIds: readonly string[]; canDemote: boolean; showPoolTag: boolean };

type TreeRowEntry =
  | { kind: "group"; key: string; poolId: string; title: string; count: number; doneCount: number; open: boolean }
  | TreeNodeRowEntry
  | { kind: "group-add"; key: string; poolId: string; title: string }
  | { kind: "footer-add"; key: string };

interface BuiltTreeSection {
  roots: readonly WorkTreeNode<BoardItem>[];
  rowByNodeId: ReadonlyMap<string, TreeNodeRowEntry>;
}

const treeRowKeyExtractor = (entry: TreeRowEntry) => entry.key;

function buildTreeSection(subset: readonly BoardItem[], showPoolTag: boolean, parentIdsOut: string[]): BuiltTreeSection {
  const roots = buildWorkTree(subset);
  const rowByNodeId = new Map<string, TreeNodeRowEntry>();
  const walk = (nodes: readonly WorkTreeNode<BoardItem>[]) => {
    const siblingIds = nodes.map(n => n.item.id);
    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i]!;
      rowByNodeId.set(n.item.id, {
        kind: "node",
        key: itemKey(n.item),
        node: n,
        siblingIds,
        canDemote: i > 0,
        showPoolTag,
      });
      if (n.children.length > 0) {
        parentIdsOut.push(n.item.id);
        walk(n.children);
      }
    }
  };
  walk(roots);
  return { roots, rowByNodeId };
}

const TreeRowItem = memo(function TreeRowItem({
  theme,
  node,
  siblingIds,
  canDemote,
  showPoolTag,
  poolName,
  collapsed,
  selected,
  busy,
  compact,
  selectable,
  checked,
  onToggleCollapse,
  onToggleSelect,
  actions,
  launches,
  design,
  pagePill,
  onOpenDesign,
  onCreateSubtask,
  onPromote,
  onDemote,
  onOpenReparent,
  onMore,
}: {
  theme: PluginTheme;
  node: WorkTreeNode<BoardItem>;
  siblingIds: readonly string[];
  canDemote: boolean;
  showPoolTag: boolean;
  poolName: string;
  collapsed: boolean;
  selected: boolean;
  busy: boolean;
  compact: boolean;
  selectable: boolean;
  checked: boolean;
  onToggleCollapse: (id: string) => void;
  onToggleSelect?: (id: string) => void;
  actions: NoteActions;
  launches?: LaunchLinks;
  design?: DesignStatus | null;
  pagePill?: PagePillInfo | null;
  onOpenDesign?: (itemId: string) => void;
  onCreateSubtask: (parent: BoardItem) => void;
  onPromote: (item: BoardItem) => void;
  onDemote: (item: BoardItem, orderedSiblingIds: readonly string[]) => void;
  onOpenReparent?: (item: BoardItem) => void;
  onMore?: (item: BoardItem) => void;
}) {
  const { colors } = theme;
  const dark = isDarkTheme(theme);
  const [hovered, setHovered] = useState(false);
  const item = node.item;
  const done = item.status === "done";
  const hasChildren = node.children.length > 0;
  const stepPx = compact ? 10 : 16;
  const visualDepth = Math.min(node.depth, compact ? 4 : 8);
  const autoSummary = item.deletedAt === null ? (sanitizeUserFacingSummary(cleanSummaryDisplay(item.autoSummary)) ?? "") : "";
  const bodyPreview = done ? "" : excerpt(item.body);
  const canPromote = node.depth > 0 || Boolean(item.parentId);
  const showDesktopQuick = !compact && !selectable && (hovered || selected);
  const showAutoUndo = item.deletedAt === null && item.kind === "task" && Boolean(item.lastAutoTransition) && item.lastActor === "reconciler";

  const rowBg = selected
    ? toneColor(theme, "accent", "soft")
    : hovered
      ? colors.surface2
      : colors.surface0;
  const rowBorder = selected
    ? toneColor(theme, "accent", "line")
    : dark
      ? withAlpha(colors.foreground, 0.06)
      : withAlpha(colors.border, 0.75);

  const cycleStatus = useCallback(() => {
    if (busy) return;
    actions.status(item, nextTaskStatus(item.status));
  }, [busy, actions, item]);

  const handleOpenDesign = useCallback(() => {
    onOpenDesign?.(item.id);
  }, [onOpenDesign, item.id]);

  return (
    <View
      testID={`tree-row-${item.id}`}
      {...webHoverProps(setHovered)}
      style={{
        position: "relative",
        borderRadius: radius.md,
        borderWidth: hairline,
        borderColor: rowBorder,
        backgroundColor: rowBg,
        overflow: "hidden",
        opacity: busy ? 0.65 : 1,
      }}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={item.title}
        aria-selected={selected}
        onPress={() => (selectable ? onToggleSelect?.(item.id) : actions.open(item))}
        style={state => ({
          position: "absolute",
          top: 0,
          right: 0,
          bottom: 0,
          left: 0,
          backgroundColor: hoverable(state).pressed ? colors.surface2 : "transparent",
        })}
      />
      <View
        style={[
          touch.through,
          {
            flexDirection: "row",
            alignItems: "flex-start",
            minHeight: compact ? 46 : 38,
            paddingLeft: space.xs + 2,
            paddingRight: space.xs + 2,
            paddingVertical: compact ? 6 : 5,
            gap: space.xs,
          },
        ]}
      >
        {/* Indentation guides */}
        {visualDepth > 0 ? (
          <View style={[touch.ignore, { flexDirection: "row", alignSelf: "stretch", flexShrink: 0, paddingTop: 2, paddingBottom: 2 }]}>
            {Array.from({ length: visualDepth }).map((_, level) => (
              <View
                key={level}
                style={{
                  width: stepPx,
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                <View style={{ width: hairline, flex: 1, backgroundColor: colors.border, opacity: 0.75 }} />
              </View>
            ))}
          </View>
        ) : null}

        {/* Expand / collapse chevron */}
        <View style={{ width: compact ? 28 : 22, flexShrink: 0, minHeight: compact ? control.compactSm : 26, alignItems: "center", justifyContent: "center" }}>
          {hasChildren ? (
            <Pressable
              testID={`tree-toggle-${item.id}`}
              accessibilityRole="button"
              accessibilityLabel={t("treeView.toggleChildren")}
              aria-expanded={!collapsed}
              hitSlop={compact ? { top: 8, bottom: 8, left: 8, right: 6 } : { top: 6, bottom: 6, left: 4, right: 4 }}
              onPress={() => onToggleCollapse(item.id)}
              style={state => ({
                width: compact ? 28 : 22,
                height: compact ? control.compactSm : 24,
                borderRadius: radius.sm,
                alignItems: "center",
                justifyContent: "center",
                backgroundColor: hoverable(state).pressed || hoverable(state).hovered ? colors.surface2 : "transparent",
              })}
            >
              <Icon name={collapsed ? "ChevronRight" : "ChevronDown"} size={iconSize.md} color={colors.foregroundMuted} />
            </Pressable>
          ) : (
            <View style={[touch.ignore, { width: 6, height: 6, borderRadius: radius.full, backgroundColor: colors.border, opacity: 0.45 }]} />
          )}
        </View>

        {/* Selection checkbox or clickable shared StatusGlyph (zero nested Pressables) */}
        {selectable ? (
          <Pressable
            accessibilityRole="checkbox"
            accessibilityState={{ checked }}
            accessibilityLabel={t("ui.selectTitle", { title: item.title })}
            onPress={() => onToggleSelect?.(item.id)}
            hitSlop={compact ? { top: 8, bottom: 8, left: 4, right: 4 } : { top: 4, bottom: 4, left: 2, right: 2 }}
            style={{ width: compact ? 30 : 24, flexShrink: 0, minHeight: compact ? control.compactSm : 26, alignItems: "center", justifyContent: "center" }}
          >
            <View
              style={{
                width: 17,
                height: 17,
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
        ) : (
          <View style={{ width: compact ? 30 : 24, flexShrink: 0, minHeight: compact ? control.compactSm : 26, alignItems: "center", justifyContent: "center" }}>
            <StatusGlyph
              testID={`tree-status-${item.id}`}
              status={item.status}
              theme={theme}
              size={iconSize.lg}
              disabled={busy}
              minTouchSize={compact ? 30 : 24}
              accessibilityLabel={t("treeView.cycleStatus", { title: item.title })}
              onPress={cycleStatus}
            />
          </View>
        )}

        {/* Title, Rollup, AI summary & metadata */}
        <View style={[touch.through, { flex: 1, minWidth: 0, gap: 4, paddingTop: compact ? 4 : 2 }]}>
          <View style={[touch.ignore, { flexDirection: "row", alignItems: "center", flexWrap: "wrap", columnGap: 6, rowGap: 4, minWidth: 0 }]}>
            <WorkTypeBadge theme={theme} type={workTypeOf(item)} />
            {item.pinned ? <Icon name="Pin" size={iconSize.sm} color={hue(theme, MARK_HUES.pinned)} /> : null}
            {item.priority === "high" ? <Icon name="Flag" size={iconSize.sm} color={hue(theme, MARK_HUES.high)} /> : null}
            <Text
              numberOfLines={2}
              style={{
                flexGrow: 1,
                flexShrink: 1,
                minWidth: 0,
                color: done ? colors.foregroundMuted : colors.foreground,
                fontSize: fontSize.body,
                lineHeight: 20,
                fontWeight: node.depth === 0 ? "600" : "500",
                textDecorationLine: done ? "line-through" : "none",
              }}
            >
              {item.title}
            </Text>
            {node.rollup.totalDescendants > 0 ? <RollupPill theme={theme} rollup={node.rollup} showPercent compact={compact} /> : null}
          </View>

          {bodyPreview ? (
            <Text
              testID={`tree-body-preview-${item.id}`}
              numberOfLines={1}
              style={[touch.ignore, { flexShrink: 1, minWidth: 0, color: colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 17 }]}
            >
              {bodyPreview}
            </Text>
          ) : null}

          {autoSummary ? (
            <View style={[touch.ignore, { flexDirection: "row", alignItems: "center", gap: 4, minWidth: 0 }]}>
              <Icon name="Sparkles" size={iconSize.sm} color={toneColor(theme, "accent", "mark")} />
              <Text style={{ ...NO_WRAP_LABEL, color: toneColor(theme, "accent", "text"), fontSize: fontSize.meta, fontWeight: "600", lineHeight: 16 }}>
                {t("vNext.aiSummaryBadge")}
              </Text>
              <Text
                testID={`tree-summary-${item.id}`}
                numberOfLines={1}
                style={{ flex: 1, flexShrink: 1, minWidth: 0, color: colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 17 }}
              >
                {autoSummary}
              </Text>
            </View>
          ) : null}

          {showPoolTag || design || pagePill || launches || showAutoUndo ? (
            <View style={[touch.through, { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }]}>
              {showPoolTag ? (
                <View style={[touch.ignore, { flexDirection: "row", alignItems: "center", flexShrink: 0, gap: 4 }]}>
                  <Icon name="Folder" size={iconSize.sm} color={colors.foregroundMuted} />
                  <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, maxWidth: 160 }}>
                    {poolName}
                  </Text>
                </View>
              ) : null}
              {pagePill ? (
                <PagePill theme={theme} stage={pagePill.stage} status={pagePill.status} queuedPosition={pagePill.queuedPosition} />
              ) : launches ? (
                <LaunchChip theme={theme} links={launches} itemId={item.id} itemStatus={item.status} hasDesign={Boolean(design)} />
              ) : null}
              {design ? <DesignLine theme={theme} status={design} onOpen={onOpenDesign ? handleOpenDesign : undefined} /> : null}
              {showAutoUndo ? (
                <AutoFlowUndoPill theme={theme} item={item} busy={busy} compact={compact} onUndo={actions.undoAutoTransition} />
              ) : null}
            </View>
          ) : null}
        </View>

        {/* Quick actions */}
        {showDesktopQuick ? (
          <View style={{ flexDirection: "row", alignItems: "center", gap: 2, flexShrink: 0, alignSelf: "center" }}>
            <IconButton
              theme={theme}
              testID={`tree-add-subtask-${item.id}`}
              icon="Plus"
              size="sm"
              compact={compact}
              label={t("treeView.addSubtask")}
              disabled={busy}
              onPress={() => onCreateSubtask(item)}
            />
            {onOpenReparent ? (
              <IconButton
                theme={theme}
                testID={`tree-reparent-${item.id}`}
                icon="GitBranch"
                size="sm"
                compact={compact}
                label={t("reparent.action")}
                disabled={busy}
                onPress={() => onOpenReparent(item)}
              />
            ) : null}
            {canPromote ? (
              <IconButton
                theme={theme}
                testID={`tree-promote-${item.id}`}
                icon="ArrowLeftToLine"
                size="sm"
                compact={compact}
                label={t("treeView.promote")}
                disabled={busy}
                onPress={() => onPromote(item)}
              />
            ) : null}
            {canDemote ? (
              <IconButton
                theme={theme}
                testID={`tree-demote-${item.id}`}
                icon="ArrowRightToLine"
                size="sm"
                compact={compact}
                label={t("treeView.demote")}
                disabled={busy}
                onPress={() => onDemote(item, siblingIds)}
              />
            ) : null}
            {onMore ? (
              <IconButton
                theme={theme}
                icon="Ellipsis"
                size="sm"
                compact={compact}
                label={t("ui.moreTitle", { title: item.title })}
                onPress={() => onMore(item)}
              />
            ) : null}
          </View>
        ) : compact && !selectable ? (
          <View style={{ flexDirection: "row", alignItems: "center", flexShrink: 0 }}>
            {onMore ? (
              <IconButton
                theme={theme}
                icon="Ellipsis"
                size="sm"
                compact={compact}
                label={t("ui.moreTitle", { title: item.title })}
                onPress={() => onMore(item)}
              />
            ) : null}
          </View>
        ) : null}
      </View>
    </View>
  );
});

/** Notion-style infinite-depth WorkNode outline tree view with persisted collapse/grouping state, rollups, and ReparentPicker. */
export function WorkTreeView({
  theme,
  hostId = "default",
  items,
  allItems,
  pools,
  poolOf,
  poolLabel,
  allowGroupByPool,
  includeInbox: includeInboxProp,
  onToggleIncludeInbox: onToggleIncludeInboxProp,
  selectedKey,
  busyKey,
  compact,
  actions,
  launches,
  designs,
  spaceOf,
  onOpenDesign,
  onOpenCreate,
  onCreateSubtask,
  onPromote,
  onDemote,
  onReparent,
  onMore,
  selectable = false,
  selectedIds = null,
  onToggleSelect,
  onOverlayOpenChange,
}: WorkTreeViewProps) {
  const { colors } = theme;
  const wbActions = useWorkbenchActions(hostId);
  const treePrefs = useWorkbenchSelector(
    hostId,
    state => ({
      treeIncludeInbox: state.treeIncludeInbox,
      treeGroupByPool: state.treeGroupByPool,
      treeCollapsedIds: state.treeCollapsedIds,
      treeCollapsedGroupIds: state.treeCollapsedGroupIds,
    }),
    (a, b) =>
      a.treeIncludeInbox === b.treeIncludeInbox
      && a.treeGroupByPool === b.treeGroupByPool
      && a.treeCollapsedIds === b.treeCollapsedIds
      && a.treeCollapsedGroupIds === b.treeCollapsedGroupIds,
  );
  const [reparentTarget, setReparentTarget] = useState<BoardItem | null>(null);
  const reparentOpen = reparentTarget !== null;

  useEffect(() => {
    onOverlayOpenChange?.(reparentOpen);
    return () => { onOverlayOpenChange?.(false); };
  }, [reparentOpen, onOverlayOpenChange]);

  const includeInbox = includeInboxProp ?? treePrefs.treeIncludeInbox;
  const groupByPool = treePrefs.treeGroupByPool;
  const collapsedIds = useMemo(() => new Set(treePrefs.treeCollapsedIds), [treePrefs.treeCollapsedIds]);
  const collapsedGroups = useMemo(() => new Set(treePrefs.treeCollapsedGroupIds), [treePrefs.treeCollapsedGroupIds]);

  const effectiveGrouped = allowGroupByPool && groupByPool;

  const toggleIncludeInbox = useCallback(() => {
    if (onToggleIncludeInboxProp) {
      onToggleIncludeInboxProp();
      return;
    }
    wbActions.patch({ treeIncludeInbox: !wbActions.store.getState().treeIncludeInbox });
  }, [onToggleIncludeInboxProp, wbActions]);

  const toggleGroupByPool = useCallback(() => {
    wbActions.patch({ treeGroupByPool: !wbActions.store.getState().treeGroupByPool });
  }, [wbActions]);

  const toggleNode = useCallback((id: string) => {
    wbActions.toggleCollapsedNode(id);
  }, [wbActions]);

  const toggleGroup = useCallback((poolId: string) => {
    wbActions.toggleCollapsedGroup(poolId);
  }, [wbActions]);

  const handleOpenReparent = useCallback((item: BoardItem) => {
    setReparentTarget(item);
  }, []);

  const canReparent = Boolean(onReparent ?? actions.reparent);

  // Precompute pagePill references per item so memoized rows keep stable prop references.
  const pagePillById = useMemo(() => {
    const map = new Map<string, PagePillInfo | null>();
    if (!spaceOf) return map;
    for (const item of items) {
      map.set(item.id, notePagePill(spaceOf(item), item.id));
    }
    return map;
  }, [items, spaceOf]);

  // Level 1 memo: builds WorkTree structures and precomputes stable per-node row entries (node + siblingIds + canDemote)
  // completely independent of collapse state so folding one branch never busts memoization on sibling/other rows.
  const treeBuild = useMemo(() => {
    const parentIds: string[] = [];
    const groupIds: string[] = [];
    if (effectiveGrouped) {
      const buckets = new Map<string, { title: string; items: BoardItem[] }>();
      for (const pool of pools) buckets.set(pool.id, { title: pool.name, items: [] });
      for (const item of items) {
        const pid = poolOf(item);
        const existing = buckets.get(pid);
        if (existing) existing.items.push(item);
        else buckets.set(pid, { title: poolLabel(item), items: [item] });
      }
      const groups: Array<{ poolId: string; title: string; count: number; doneCount: number; section: BuiltTreeSection }> = [];
      for (const [poolId, bucket] of buckets) {
        if (!bucket.items.length) continue;
        groupIds.push(poolId);
        let doneCount = 0;
        for (const entry of bucket.items) if (entry.status === "done") doneCount++;
        groups.push({
          poolId,
          title: bucket.title,
          count: bucket.items.length,
          doneCount,
          section: buildTreeSection(bucket.items, false, parentIds),
        });
      }
      return { grouped: true as const, groups, flatSection: null, allParentIds: parentIds, groupPoolIds: groupIds };
    }
    const flatSection = buildTreeSection(items, allowGroupByPool, parentIds);
    return { grouped: false as const, groups: null, flatSection, allParentIds: parentIds, groupPoolIds: groupIds };
  }, [items, pools, poolOf, poolLabel, effectiveGrouped, allowGroupByPool]);

  const { allParentIds, groupPoolIds } = treeBuild;

  // Level 2 memo: fast linear flatten reusing Level 1's stable `TreeNodeRowEntry` objects (`node` + `siblingIds`).
  const rows = useMemo(() => {
    const out: TreeRowEntry[] = [];
    if (effectiveGrouped && treeBuild.grouped) {
      for (const group of treeBuild.groups) {
        const open = !collapsedGroups.has(group.poolId);
        out.push({
          kind: "group",
          key: `group:${group.poolId}`,
          poolId: group.poolId,
          title: group.title,
          count: group.count,
          doneCount: group.doneCount,
          open,
        });
        if (open) {
          const flat = flattenWorkTree(group.section.roots, collapsedIds);
          for (const n of flat) {
            const row = group.section.rowByNodeId.get(n.item.id);
            if (row) out.push(row);
          }
          out.push({ kind: "group-add", key: `add:${group.poolId}`, poolId: group.poolId, title: group.title });
        }
      }
    } else if (treeBuild.flatSection) {
      const flat = flattenWorkTree(treeBuild.flatSection.roots, collapsedIds);
      for (const n of flat) {
        const row = treeBuild.flatSection.rowByNodeId.get(n.item.id);
        if (row) out.push(row);
      }
      if (items.length > 0) out.push({ kind: "footer-add", key: "footer-add" });
    }
    return out;
  }, [treeBuild, collapsedIds, collapsedGroups, effectiveGrouped, items.length]);

  const listContentContainerStyle = useMemo(() => ({
    paddingHorizontal: space.md,
    paddingTop: space.sm,
    paddingBottom: compact ? 84 : space.xxl,
    gap: 5,
  }), [compact]);

  const expandAll = useCallback(() => {
    wbActions.setCollapsedNodes([]);
    wbActions.setCollapsedGroups([]);
  }, [wbActions]);

  const collapseAll = useCallback(() => {
    wbActions.setCollapsedNodes(allParentIds);
    if (effectiveGrouped && groupPoolIds.length > 1) {
      wbActions.setCollapsedGroups(groupPoolIds);
    }
  }, [wbActions, allParentIds, effectiveGrouped, groupPoolIds]);

  const hasExpandable = allParentIds.length > 0 || (effectiveGrouped && groupPoolIds.length > 0);
  const anyCollapsed = collapsedIds.size > 0 || collapsedGroups.size > 0;
  const reparentPoolItems = allItems ?? items;

  const renderEntry = useCallback(({ item: entry }: { item: TreeRowEntry }) => {
    if (entry.kind === "group") {
      return (
        <View style={{ marginTop: space.xs }}>
          <GroupHeader
            theme={theme}
            title={entry.title}
            count={entry.count}
            open={entry.open}
            onToggle={() => toggleGroup(entry.poolId)}
            leading={<ScopeMark theme={theme} project={{ id: entry.poolId, name: entry.title, path: "" }} size={15} />}
            color={colors.foreground}
          />
        </View>
      );
    }
    if (entry.kind === "group-add" || entry.kind === "footer-add") {
      const targetPoolId = entry.kind === "group-add" ? entry.poolId : undefined;
      return (
        <Pressable
          testID={entry.kind === "group-add" ? `tree-add-in-${entry.poolId}` : "tree-add-root"}
          accessibilityRole="button"
          accessibilityLabel={t("treeView.newTaskInGroup")}
          hitSlop={compact ? { top: 6, bottom: 6, left: 4, right: 4 } : undefined}
          onPress={() => onOpenCreate("todo", targetPoolId ? { poolId: targetPoolId } : undefined)}
          style={state => ({
            width: "100%",
            alignSelf: "stretch",
            flexDirection: "row",
            alignItems: "center",
            gap: space.xs + 2,
            minHeight: compact ? control.compactSm : control.sm,
            paddingHorizontal: space.md,
            marginBottom: space.xs,
            borderRadius: radius.md,
            borderWidth: hairline,
            borderStyle: "dashed",
            borderColor: colors.border,
            backgroundColor: hoverable(state).pressed || hoverable(state).hovered ? colors.surface2 : "transparent",
          })}
        >
          <Icon name="Plus" size={iconSize.md} color={colors.foregroundMuted} />
          <Text style={{ ...NO_WRAP_LABEL, color: colors.foregroundMuted, fontSize: fontSize.small, fontWeight: "500" }}>
            {t("treeView.newTaskInGroup")}
          </Text>
        </Pressable>
      );
    }
    const item = entry.node.item;
    const rowKey = itemKey(item);
    return (
      <TreeRowItem
        theme={theme}
        node={entry.node}
        siblingIds={entry.siblingIds}
        canDemote={entry.canDemote}
        showPoolTag={entry.showPoolTag}
        poolName={poolLabel(item)}
        collapsed={collapsedIds.has(item.id)}
        selected={selectedKey === rowKey}
        busy={busyKey === rowKey}
        compact={compact}
        selectable={selectable}
        checked={Boolean(selectedIds?.has(item.id))}
        onToggleCollapse={toggleNode}
        onToggleSelect={onToggleSelect}
        actions={actions}
        launches={launches}
        design={designs?.[item.id] ?? null}
        pagePill={pagePillById.get(item.id) ?? null}
        onOpenDesign={onOpenDesign}
        onCreateSubtask={onCreateSubtask}
        onPromote={onPromote}
        onDemote={onDemote}
        onOpenReparent={canReparent ? handleOpenReparent : undefined}
        onMore={onMore}
      />
    );
  }, [
    theme, colors, compact, poolLabel, collapsedIds, selectedKey, busyKey, selectable, selectedIds,
    toggleGroup, toggleNode, onToggleSelect, actions, launches, designs, pagePillById,
    onOpenDesign, onOpenCreate, onCreateSubtask, onPromote, onDemote, canReparent, handleOpenReparent, onMore,
  ]);

  return (
    <View testID="work-tree-view" style={{ flex: 1, minHeight: 0 }}>
      {/* Tree controls bar */}
      <View
        style={{
          flexDirection: "row",
          flexWrap: "wrap",
          alignItems: "center",
          columnGap: space.sm,
          rowGap: space.xs + 2,
          paddingHorizontal: space.md,
          paddingVertical: space.xs + 2,
          borderBottomWidth: hairline,
          borderBottomColor: colors.border,
          backgroundColor: colors.surface0,
        }}
      >
        <Text style={{ ...NO_WRAP_LABEL, color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "500", fontVariant: ["tabular-nums"] }}>
          {t("treeView.nodeCount", { count: items.length })}
        </Text>
        <Spacer />
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.sm }}>
          <Chip
            theme={theme}
            testID="tree-include-inbox"
            icon="Inbox"
            label={t("treeView.includeInbox")}
            selected={includeInbox}
            tone={includeInbox ? "accent" : undefined}
            compact={compact}
            onPress={toggleIncludeInbox}
          />
          {allowGroupByPool ? (
            <Chip
              theme={theme}
              testID="tree-group-toggle"
              icon={groupByPool ? "FolderTree" : "ListTree"}
              label={groupByPool ? t("treeView.groupByProject") : t("treeView.flatOutline")}
              selected={groupByPool}
              compact={compact}
              onPress={toggleGroupByPool}
            />
          ) : null}
          {hasExpandable ? (
            <Button
              theme={theme}
              testID="tree-expand-collapse"
              label={anyCollapsed ? t("treeView.expandAll") : t("treeView.collapseAll")}
              icon={anyCollapsed ? "ChevronsUpDown" : "ChevronsDownUp"}
              size="sm"
              compact={compact}
              variant="ghost"
              onPress={anyCollapsed ? expandAll : collapseAll}
            />
          ) : null}
        </View>
      </View>

      {items.length === 0 ? (
        <View style={{ flex: 1, justifyContent: "center", padding: space.lg }}>
          <EmptyState
            theme={theme}
            icon="ListTree"
            tone="accent"
            title={t("treeView.emptyTitle")}
            message={t("treeView.emptyHint")}
            action={{ label: t("treeView.newTaskInGroup"), icon: "Plus", onPress: () => onOpenCreate("todo") }}
          />
        </View>
      ) : (
        <FlatList
          data={rows}
          keyExtractor={treeRowKeyExtractor}
          initialNumToRender={20}
          maxToRenderPerBatch={15}
          windowSize={7}
          style={{ flex: 1 }}
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={listContentContainerStyle}
          renderItem={renderEntry}
        />
      )}

      {reparentTarget ? (
        <ReparentPicker
          itemId={reparentTarget.id}
          currentParentId={reparentTarget.parentId ?? null}
          items={reparentPoolItems}
          pools={pools}
          theme={theme}
          open={true}
          busy={busyKey === itemKey(reparentTarget)}
          onClose={() => setReparentTarget(null)}
          onSelectParent={nextParentId => {
            const target = reparentTarget;
            setReparentTarget(null);
            if (onReparent) void onReparent(target, nextParentId);
            else actions.reparent?.(target, nextParentId);
          }}
        />
      ) : null}
    </View>
  );
}
