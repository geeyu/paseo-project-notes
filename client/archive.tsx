import { t } from "../shared/text";
import { Icon, ScrollView } from "@getpaseo/plugin/client/ui";
import type { PluginTheme } from "@getpaseo/plugin";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { INBOX_PROJECT_ID, type BoardItem } from "../shared/board";
import { effectiveItemPoolId } from "../shared/display-labels";
import type { Pool } from "../shared/taxonomy";
import { AdaptiveModal, Badge, Banner, Button, Chip, EmptyState, SearchField, VirtualFlatList, cardElevation, fontSize, hairline, iconSize, radius, relativeTime, space } from "./kit";
import { ArchiveTabs, itemKey, type ArchiveTab } from "./archive-tabs";
import type { LaunchLinks } from "./launch-chip";
import { StatusGlyph } from "./primitives/task-status";
import type { NoteActions } from "./ui";
import { primaryLaunch, launchEntries } from "./launch-status";
import { DesignLine, useDesignStatus } from "./design";
import { searchIndexed, searchText } from "./search";

type ArchivePanelProps = {
  theme: PluginTheme; hostId?: string; compact?: boolean; open: boolean; onClose(): void; initialTab?: ArchiveTab;
  items: readonly BoardItem[];
  pools?: readonly Pool[];
  poolLabel(item: BoardItem): string;
  actions: NoteActions; busyKey?: string | null;
  launches?: LaunchLinks;
  onOpenDesign?: (itemId: string) => void;
  onPurge?: (item: BoardItem) => void;
  onOpenItem?: (item: BoardItem) => void;
  onEmptyTrash?: () => void;
};

/**
 * 归档与回收站: completed tasks and the recycle bin (restore / purge) with instant search & project filtering.
 * Read-only derivation: status is never written here except by explicit task actions.
 */
export function ArchivePanel(props: ArchivePanelProps) {
  if (!props.open) return null;
  return <ArchivePanelContent {...props} />;
}

function ArchivePanelContent({ theme, hostId, compact = false, open, onClose, initialTab = "done", items, pools, poolLabel, actions, busyKey, launches, onOpenDesign, onPurge, onOpenItem, onEmptyTrash }: ArchivePanelProps) {
  const { colors } = theme;
  const [tab, setTab] = useState<ArchiveTab>(initialTab === "trash" ? "trash" : "done");
  const [search, setSearch] = useState("");
  const [poolFilterId, setPoolFilterId] = useState<string | null>(null);
  const [purgeTarget, setPurgeTarget] = useState<BoardItem | null>(null);
  const [confirmEmpty, setConfirmEmpty] = useState(false);

  useEffect(() => {
    setTab(initialTab === "trash" ? "trash" : "done");
    setSearch("");
    setPoolFilterId(null);
    setConfirmEmpty(false);
    setPurgeTarget(null);
  }, [initialTab]);

  const allDoneItems = useMemo(
    () => items
      .filter(item => (item.kind === "task" || item.kind === "idea") && item.status === "done" && item.deletedAt === null)
      .sort((a, b) => (b.completedAt ?? b.updatedAt).localeCompare(a.completedAt ?? a.updatedAt)),
    [items],
  );
  const allTrashItems = useMemo(
    () => items
      .filter(item => item.deletedAt !== null)
      .sort((a, b) => (b.deletedAt ?? "").localeCompare(a.deletedAt ?? "")),
    [items],
  );

  // Project filter options: use provided pools or derive distinct projects from archived items.
  const projectPills = useMemo(() => {
    const counts = new Map<string, number>();
    const source = tab === "done" ? allDoneItems : allTrashItems;
    for (const item of source) {
      const pid = effectiveItemPoolId(item) ?? INBOX_PROJECT_ID;
      counts.set(pid, (counts.get(pid) ?? 0) + 1);
    }
    if (pools && pools.length > 0) {
      return pools
        .filter(pool => (counts.get(pool.id) ?? 0) > 0 || pool.id === poolFilterId)
        .map(pool => ({ id: pool.id, name: pool.name, count: counts.get(pool.id) ?? 0 }));
    }
    const derived = new Map<string, string>();
    for (const item of source) {
      const pid = effectiveItemPoolId(item) ?? INBOX_PROJECT_ID;
      if (!derived.has(pid)) derived.set(pid, poolLabel(item));
    }
    return [...derived.entries()].map(([id, name]) => ({ id, name, count: counts.get(id) ?? 0 }));
  }, [tab, allDoneItems, allTrashItems, pools, poolFilterId, poolLabel]);

  const filterList = useCallback((list: readonly BoardItem[]) => {
    const byPool = poolFilterId === null ? list : list.filter(item => (effectiveItemPoolId(item) ?? INBOX_PROJECT_ID) === poolFilterId);
    const trimmed = search.trim();
    if (!trimmed) return byPool;
    const indexed = byPool.map(item => ({ item, text: searchText(item, { poolName: poolLabel(item) }) }));
    return searchIndexed(indexed, trimmed);
  }, [poolFilterId, search, poolLabel]);

  const doneItems = useMemo(() => filterList(allDoneItems), [allDoneItems, filterList]);
  const trashItems = useMemo(() => filterList(allTrashItems), [allTrashItems, filterList]);
  const designItemIds = useMemo(() => doneItems.slice(0, 50).map(item => item.id), [doneItems]);
  const designs = useDesignStatus(hostId, designItemIds);

  const openSession = useCallback((item: BoardItem) => {
    if (!launches?.directory || !launches.open) return;
    const entry = primaryLaunch(launchEntries(launches.directory, item.id, launches.records(item.id)));
    if (entry?.agentId) {
      onClose();
      launches.open(entry.agentId);
    }
  }, [launches, onClose]);

  const hasSession = useCallback((item: BoardItem) => {
    if (!launches?.directory || !launches.open) return false;
    const entry = primaryLaunch(launchEntries(launches.directory, item.id, launches.records(item.id)));
    return Boolean(entry?.agentId);
  }, [launches]);

  const inlineConfirm = useCallback((message: string, hint: string | null, onConfirm: () => void, onCancel: () => void) =>
    <View style={{ gap: space.xs, padding: space.sm, borderRadius: radius.md, borderWidth: hairline, borderColor: colors.border, backgroundColor: colors.surface0 }}>
      <Banner theme={theme} tone="danger" message={message} />
      {hint ? <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small }}>{hint}</Text> : null}
      <View style={{ flexDirection: "row", gap: space.sm }}>
        <Button theme={theme} label={t("board.cancel")} size="sm" compact={compact} onPress={onCancel} />
        <Button theme={theme} label={t("board.confirmPurge")} tone="danger" size="sm" compact={compact} onPress={onConfirm} />
      </View>
    </View>, [colors.border, colors.foregroundMuted, colors.surface0, compact, theme]);

  const renderDoneItem = useCallback(({ item }: { item: BoardItem }) => {
    const busy = busyKey === itemKey(item);
    const design = designs[item.id] ?? null;
    const canOpenSession = hasSession(item);
    return <View style={[{ gap: space.xs + 2, padding: space.sm + 2, borderRadius: radius.lg, borderWidth: hairline, borderColor: colors.border, backgroundColor: colors.surface1 }, cardElevation(theme)]}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
        <Pressable accessibilityRole="button" accessibilityLabel={item.title} style={{ flex: 1, minWidth: 0 }} onPress={() => onOpenItem?.(item)}>
          <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: fontSize.body, fontWeight: "600" }}>{item.title}</Text>
        </Pressable>
        <Badge theme={theme} label={t("ui.done")} tone="success" />
      </View>
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.xs + 2 }}>
        <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{poolLabel(item)}</Text>
        <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{t("ui.metaSeparator")}</Text>
        <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontVariant: ["tabular-nums"] }}>
          {relativeTime(item.completedAt ?? item.updatedAt)}
        </Text>
      </View>
      {design ? <DesignLine theme={theme} status={design} onOpen={onOpenDesign ? () => onOpenDesign(item.id) : undefined} /> : null}
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
        <Button theme={theme} label={t("archivePage.reopen")} icon="RotateCcw" size="sm" compact={compact} disabled={busy} onPress={() => actions.status(item, "todo")} />
        {canOpenSession ? <Button theme={theme} label={t("archivePage.openSession")} icon="ArrowUpRight" size="sm" compact={compact} onPress={() => openSession(item)} /> : null}
        <Button theme={theme} label={t("archivePage.toTrash")} icon="Trash2" size="sm" compact={compact} variant="ghost" disabled={busy} onPress={() => actions.remove(item)} />
      </View>
    </View>;
  }, [actions, busyKey, colors.border, colors.foreground, colors.foregroundMuted, colors.surface1, compact, designs, hasSession, onOpenDesign, onOpenItem, openSession, poolLabel, theme]);

  const renderTrashItem = useCallback(({ item }: { item: BoardItem }) => {
    const key = itemKey(item);
    const busy = busyKey === key;
    const confirmingPurge = purgeTarget !== null && itemKey(purgeTarget) === key;
    return <View style={[{ gap: space.xs + 2, padding: space.sm + 2, borderRadius: radius.lg, borderWidth: hairline, borderColor: colors.border, backgroundColor: colors.surface1 }, cardElevation(theme)]}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
        {item.kind === "task" ? <StatusGlyph theme={theme} status={item.status} size={iconSize.md} /> : <Icon name={item.kind === "prompt" ? "Terminal" : "Lightbulb"} size={iconSize.md} color={colors.foregroundMuted} />}
        <Pressable accessibilityRole="button" accessibilityLabel={item.title} style={{ flex: 1, minWidth: 0 }} onPress={() => onOpenItem?.(item)}>
          <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: fontSize.body, fontWeight: "500" }}>{item.title}</Text>
        </Pressable>
      </View>
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.xs + 2 }}>
        <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{poolLabel(item)}</Text>
        <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{t("ui.metaSeparator")}</Text>
        <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>
          {t("archivePage.trashedAt", { time: relativeTime(item.deletedAt) })}
        </Text>
      </View>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
        <Button theme={theme} label={t("archivePage.restore")} icon="RotateCcw" size="sm" compact={compact} tone="success" disabled={busy}
          accessibilityLabel={t("ui.restoreTitle", { title: item.title })} onPress={() => actions.restore(item)} />
        <Button theme={theme} label={t("archivePage.purge")} icon="Trash2" size="sm" compact={compact} tone="danger" disabled={busy} onPress={() => { setConfirmEmpty(false); setPurgeTarget(item); }} />
      </View>
      {confirmingPurge ? inlineConfirm(
        t("board.purgeWarning", { title: item.title }),
        t("archivePage.purgeHint"),
        () => { setPurgeTarget(null); onPurge?.(item); },
        () => setPurgeTarget(null),
      ) : null}
    </View>;
  }, [actions, busyKey, colors.border, colors.foregroundMuted, colors.surface1, compact, inlineConfirm, onOpenItem, onPurge, poolLabel, purgeTarget, theme]);

  const hasFilter = search.trim().length > 0 || poolFilterId !== null;
  const clearFilters = useCallback(() => {
    setSearch("");
    setPoolFilterId(null);
  }, []);
  const listContentContainerStyle = useMemo(() => ({
    paddingHorizontal: space.lg,
    paddingTop: space.xs,
    paddingBottom: space.lg,
    gap: space.md,
  }), []);

  return <AdaptiveModal theme={theme} title={t("archivePage.title")} open={open} onOpenChange={value => { if (!value) onClose(); }} scrollable={false} layer="MODAL" contentContainerStyle={{ padding: 0, gap: 0 }}>
      <View style={{ flex: 1, minHeight: 0 }}>
        <View style={{ flexShrink: 0, paddingHorizontal: space.lg, paddingTop: space.lg, paddingBottom: space.sm, gap: space.md }}>
          <ArchiveTabs
            theme={theme}
            value={tab}
            onChange={value => { setTab(value === "trash" ? "trash" : "done"); setConfirmEmpty(false); setPurgeTarget(null); }}
            counts={{ done: allDoneItems.length, trash: allTrashItems.length }}
          />

          {/* Search & Project filter strip */}
          <View style={{ gap: space.xs + 2 }}>
            <SearchField
              theme={theme}
              value={search}
              onChangeText={setSearch}
              placeholder={t("archivePage.searchPlaceholder")}
              accessibilityLabel={t("archivePage.searchPlaceholder")}
              grow={false}
            />
            {projectPills.length > 1 || poolFilterId !== null ? <ScrollView horizontal showsHorizontalScrollIndicator={false} keyboardShouldPersistTaps="handled"
              style={{ flexGrow: 0, flexShrink: 0 }}
              contentContainerStyle={{ flexDirection: "row", alignItems: "center", gap: space.xs + 2 }}>
              <Chip
                theme={theme}
                testID="archive-filter-pool-all"
                label={t("library.allProjects")}
                count={tab === "done" ? allDoneItems.length : allTrashItems.length}
                selected={poolFilterId === null}
                compact={compact}
                tone={poolFilterId === null ? "accent" : undefined}
                onPress={() => setPoolFilterId(null)}
              />
              {projectPills.map(pill => {
                const selected = poolFilterId === pill.id;
                return <Chip
                  key={pill.id}
                  theme={theme}
                  testID={`archive-filter-pool-${pill.id}`}
                  label={pill.name}
                  count={pill.count}
                  selected={selected}
                  compact={compact}
                  tone={selected ? "accent" : undefined}
                  onPress={() => setPoolFilterId(selected ? null : pill.id)}
                />;
              })}
            </ScrollView> : null}
          </View>

          {tab === "trash" && allTrashItems.length > 0 ? <>
            <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
              <Text style={{ flex: 1, minWidth: 0, color: colors.foregroundMuted, fontSize: fontSize.small }}>{t("archivePage.trashHint")}</Text>
              {onEmptyTrash ? <Button theme={theme} label={t("board.emptyTrash")} icon="Trash2" tone="danger" size="sm" compact={compact} disabled={!allTrashItems.length} onPress={() => { setPurgeTarget(null); setConfirmEmpty(true); }} /> : null}
            </View>
            {confirmEmpty ? inlineConfirm(t("board.emptyTrashWarning", { count: allTrashItems.length }), null,
              () => { setConfirmEmpty(false); onEmptyTrash?.(); }, () => setConfirmEmpty(false)) : null}
          </> : null}
        </View>

        {tab === "done" ? (
          doneItems.length > 0 ? (
            <VirtualFlatList
              data={doneItems as BoardItem[]}
              keyExtractor={itemKey}
              initialNumToRender={12}
              maxToRenderPerBatch={12}
              windowSize={5}
              style={{ flex: 1, minHeight: 0 }}
              keyboardShouldPersistTaps="handled"
              contentContainerStyle={listContentContainerStyle}
              renderItem={renderDoneItem}
            />
          ) : (
            <View style={{ paddingHorizontal: space.lg, paddingBottom: space.lg }}>
              <EmptyState
                theme={theme}
                icon={hasFilter ? "Search" : "CheckCircle2"}
                tone={hasFilter ? "neutral" : "success"}
                title={hasFilter ? t("boardShell.emptyFiltered") : t("archivePage.doneEmpty")}
                action={hasFilter ? { label: t("filters.clearAll"), icon: "X", onPress: clearFilters } : undefined}
              />
            </View>
          )
        ) : allTrashItems.length === 0 ? (
          <View style={{ paddingHorizontal: space.lg, paddingBottom: space.lg }}>
            <EmptyState theme={theme} icon="Trash2" tone="neutral" title={t("board.trashEmpty")} />
          </View>
        ) : trashItems.length > 0 ? (
          <VirtualFlatList
            data={trashItems as BoardItem[]}
            keyExtractor={itemKey}
            initialNumToRender={12}
            maxToRenderPerBatch={12}
            windowSize={5}
            style={{ flex: 1, minHeight: 0 }}
            keyboardShouldPersistTaps="handled"
            contentContainerStyle={listContentContainerStyle}
            renderItem={renderTrashItem}
          />
        ) : (
          <View style={{ paddingHorizontal: space.lg, paddingBottom: space.lg }}>
            <EmptyState
              theme={theme}
              icon="Search"
              tone="neutral"
              title={t("boardShell.emptyFiltered")}
              action={{ label: t("filters.clearAll"), icon: "X", onPress: clearFilters }}
            />
          </View>
        )}
      </View>
  </AdaptiveModal>;
}
