import { t } from "../shared/text";
import { currentLanguage } from "../shared/i18n";
import { Icon, Modal, ScrollView, TextInput } from "@getpaseo/plugin/client/ui";
import type { PluginTheme } from "@getpaseo/plugin";
import { useEffect, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { INBOX_PROJECT_ID, type BoardItem } from "../shared/board";
import { effectiveItemPoolId } from "../shared/display-labels";
import type { Pool } from "../shared/taxonomy";
import { Banner, Button, Chip, IconButton, Spacer, fontSize, hairline, radius, relativeTime, space } from "./kit";
import { ArchiveTabs, StatusGlyph, itemKey, type ArchiveTab, type NoteActions } from "./ui";
import type { LaunchLinks } from "./launch-ui";
import { primaryLaunch, launchEntries } from "./launch-status";
import { DesignLine, useDesignStatus } from "./design";
import { searchIndexed, searchText } from "./search";

/**
 * 归档与回收站: completed tasks and the recycle bin (restore / purge) with instant search & project filtering.
 * Read-only derivation: status is never written here except by explicit task actions.
 */
export function ArchivePanel({ theme, hostId, open, onClose, initialTab = "done", items, pools, poolLabel, actions, busyKey, launches, onOpenDesign, onPurge, onOpenItem, onEmptyTrash }: {
  theme: PluginTheme; hostId?: string; open: boolean; onClose(): void; initialTab?: ArchiveTab;
  items: readonly BoardItem[];
  pools?: readonly Pool[];
  poolLabel(item: BoardItem): string;
  actions: NoteActions; busyKey?: string | null;
  launches?: LaunchLinks;
  onOpenDesign?: (itemId: string) => void;
  onPurge?: (item: BoardItem) => void;
  onOpenItem?: (item: BoardItem) => void;
  onEmptyTrash?: () => void;
}) {
  const { colors } = theme;
  const [tab, setTab] = useState<ArchiveTab>(initialTab === "trash" ? "trash" : "done");
  const [search, setSearch] = useState("");
  const [poolFilterId, setPoolFilterId] = useState<string | null>(null);
  const [purgeTarget, setPurgeTarget] = useState<BoardItem | null>(null);
  const [confirmEmpty, setConfirmEmpty] = useState(false);

  useEffect(() => {
    if (open) {
      setTab(initialTab === "trash" ? "trash" : "done");
      setSearch("");
      setPoolFilterId(null);
      setConfirmEmpty(false);
      setPurgeTarget(null);
    }
  }, [open, initialTab]);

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

  const filterList = (list: readonly BoardItem[]) => {
    const byPool = poolFilterId === null ? list : list.filter(item => (effectiveItemPoolId(item) ?? INBOX_PROJECT_ID) === poolFilterId);
    const trimmed = search.trim();
    if (!trimmed) return byPool;
    const indexed = byPool.map(item => ({ item, text: searchText(item, { poolName: poolLabel(item) }) }));
    return searchIndexed(indexed, trimmed);
  };

  const doneItems = useMemo(() => filterList(allDoneItems), [allDoneItems, poolFilterId, search, poolLabel]);
  const trashItems = useMemo(() => filterList(allTrashItems), [allTrashItems, poolFilterId, search, poolLabel]);
  const designItemIds = useMemo(() => (open ? doneItems.slice(0, 50).map(item => item.id) : []), [open, doneItems]);
  const designs = useDesignStatus(hostId ?? "", designItemIds);

  const openSession = (item: BoardItem) => {
    if (!launches?.directory) return;
    const entry = primaryLaunch(launchEntries(launches.directory, item.id, launches.records(item.id)));
    if (entry?.agentId) launches.open?.(entry.agentId);
  };

  const hasSession = (item: BoardItem) => {
    if (!launches?.directory || !launches.open) return false;
    const entry = primaryLaunch(launchEntries(launches.directory, item.id, launches.records(item.id)));
    return Boolean(entry?.agentId);
  };

  const doneRow = (item: BoardItem) => {
    const busy = busyKey === itemKey(item);
    const design = designs[item.id] ?? null;
    const canOpenSession = hasSession(item);
    return <View key={itemKey(item)} style={{ gap: space.xs + 2, padding: space.sm + 2, borderRadius: radius.lg, borderWidth: hairline, borderColor: colors.border, backgroundColor: colors.surface1 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
        <Pressable accessibilityRole="button" accessibilityLabel={item.title} style={{ flex: 1, minWidth: 0 }} onPress={() => onOpenItem?.(item)}>
          <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: fontSize.body, fontWeight: "600" }}>{item.title}</Text>
        </Pressable>
        <Chip theme={theme} label={t("ui.done")} tone="success" selected />
      </View>
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.xs + 2 }}>
        <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{poolLabel(item)}</Text>
        <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{t("ui.metaSeparator")}</Text>
        <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontVariant: ["tabular-nums"] }}>
          {item.completedAt ? new Date(item.completedAt).toLocaleString(currentLanguage()) : relativeTime(item.updatedAt)}
        </Text>
      </View>
      {design ? <DesignLine theme={theme} status={design} onOpen={onOpenDesign ? () => onOpenDesign(item.id) : undefined} /> : null}
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
        <Button theme={theme} label={t("archivePage.reopen")} icon="RotateCcw" size="sm" disabled={busy} onPress={() => actions.status(item, "todo")} />
        {canOpenSession ? <Button theme={theme} label={t("archivePage.openSession")} icon="ArrowUpRight" size="sm" onPress={() => openSession(item)} /> : null}
        {design ? <Button theme={theme} label={t("archivePage.openDesign")} icon="Frame" size="sm" onPress={() => onOpenDesign?.(item.id)} /> : null}
        <Button theme={theme} label={t("archivePage.toTrash")} icon="Trash2" size="sm" variant="ghost" disabled={busy} onPress={() => actions.remove(item)} />
      </View>
    </View>;
  };

  const trashRow = (item: BoardItem) => {
    const busy = busyKey === itemKey(item);
    return <View key={itemKey(item)} style={{ gap: space.xs + 2, padding: space.sm + 2, borderRadius: radius.lg, borderWidth: hairline, borderColor: colors.border, backgroundColor: colors.surface1 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
        {item.kind === "task" ? <StatusGlyph theme={theme} status={item.status} size={14} /> : <Icon name={item.kind === "prompt" ? "Terminal" : "Lightbulb"} size={14} color={colors.foregroundMuted} />}
        <Pressable accessibilityRole="button" accessibilityLabel={item.title} style={{ flex: 1, minWidth: 0 }} onPress={() => onOpenItem?.(item)}>
          <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: fontSize.body, fontWeight: "500" }}>{item.title}</Text>
        </Pressable>
      </View>
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.xs + 2 }}>
        <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{poolLabel(item)}</Text>
        <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{t("ui.metaSeparator")}</Text>
        <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>
          {t("archivePage.trashedAt", { time: item.deletedAt ? new Date(item.deletedAt).toLocaleString(currentLanguage()) : "" })}
        </Text>
      </View>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
        <Button theme={theme} label={t("archivePage.restore")} icon="RotateCcw" size="sm" tone="success" disabled={busy}
          accessibilityLabel={t("ui.restoreTitle", { title: item.title })} onPress={() => actions.restore(item)} />
        <Button theme={theme} label={t("archivePage.purge")} icon="Trash2" size="sm" tone="danger" disabled={busy} onPress={() => setPurgeTarget(item)} />
      </View>
    </View>;
  };

  const inlineConfirm = (message: string, hint: string | null, onConfirm: () => void, onCancel: () => void) =>
    <View style={{ gap: space.xs, padding: space.sm, borderRadius: radius.md, borderWidth: hairline, borderColor: colors.border, backgroundColor: colors.surface1 }}>
      <Banner theme={theme} tone="danger" message={message} />
      {hint ? <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small }}>{hint}</Text> : null}
      <View style={{ flexDirection: "row", gap: space.sm }}>
        <Button theme={theme} label={t("board.cancel")} size="sm" onPress={onCancel} />
        <Button theme={theme} label={t("board.confirmPurge")} tone="danger" size="sm" onPress={onConfirm} />
      </View>
    </View>;

  const hasFilter = search.trim().length > 0 || poolFilterId !== null;

  return <Modal title={t("archivePage.title")} open={open} onOpenChange={value => { if (!value) onClose(); }}>
    <Modal.Content contentContainerStyle={{ padding: space.lg, gap: space.md }}>
      <ArchiveTabs
        theme={theme}
        value={tab}
        onChange={value => { setTab(value === "trash" ? "trash" : "done"); setConfirmEmpty(false); setPurgeTarget(null); }}
        counts={{ done: allDoneItems.length, trash: allTrashItems.length }}
      />

      {/* Search & Project filter strip */}
      <View style={{ gap: space.xs + 2 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs + 2, minHeight: 36, paddingLeft: 10, paddingRight: search ? space.xxs : 10, borderRadius: radius.md, backgroundColor: colors.surface2 }}>
          <Icon name="Search" size={14} color={colors.foregroundMuted} />
          <TextInput
            testID="archive-search-input"
            accessibilityLabel={t("archivePage.searchPlaceholder")}
            value={search}
            onChangeText={setSearch}
            placeholder={t("archivePage.searchPlaceholder")}
            placeholderTextColor={colors.foregroundMuted}
            autoCapitalize="none"
            autoCorrect={false}
            returnKeyType="search"
            style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: 16, paddingVertical: 6 }}
          />
          {search ? <IconButton theme={theme} icon="X" label={t("archivePage.clearSearch")} size="sm" onPress={() => setSearch("")} /> : null}
        </View>
        {projectPills.length > 1 || poolFilterId !== null ? <ScrollView horizontal showsHorizontalScrollIndicator={false} keyboardShouldPersistTaps="handled"
          style={{ flexGrow: 0, flexShrink: 0 }}
          contentContainerStyle={{ flexDirection: "row", alignItems: "center", gap: space.xs + 2 }}>
          <Chip
            theme={theme}
            testID="archive-filter-pool-all"
            label={t("library.allProjects")}
            count={tab === "done" ? allDoneItems.length : allTrashItems.length}
            selected={poolFilterId === null}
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
              tone={selected ? "accent" : undefined}
              onPress={() => setPoolFilterId(selected ? null : pill.id)}
            />;
          })}
        </ScrollView> : null}
      </View>

      {tab === "done" ? <>
        {doneItems.length ? doneItems.slice(0, 100).map(doneRow)
          : <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small, paddingVertical: space.md }}>
              {hasFilter ? t("boardShell.emptyFiltered") : t("archivePage.doneEmpty")}
            </Text>}
      </> : null}

      {tab === "trash" ? <>
        {allTrashItems.length ? <>
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
            <Text style={{ flex: 1, minWidth: 0, color: colors.foregroundMuted, fontSize: fontSize.small }}>{t("archivePage.trashHint")}</Text>
            {onEmptyTrash ? <Button theme={theme} label={t("board.emptyTrash")} icon="Trash2" tone="danger" size="sm" disabled={!allTrashItems.length} onPress={() => setConfirmEmpty(true)} /> : null}
          </View>
          {confirmEmpty ? inlineConfirm(t("board.emptyTrashWarning", { count: allTrashItems.length }), null,
            () => { setConfirmEmpty(false); onEmptyTrash?.(); }, () => setConfirmEmpty(false)) : null}
          {purgeTarget ? inlineConfirm(t("board.purgeWarning", { title: purgeTarget.title }), t("archivePage.purgeHint"),
            () => { const target = purgeTarget; setPurgeTarget(null); if (target) onPurge?.(target); }, () => setPurgeTarget(null)) : null}
          {trashItems.length ? trashItems.slice(0, 100).map(trashRow)
            : <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small, paddingVertical: space.md }}>{t("boardShell.emptyFiltered")}</Text>}
        </> : <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small, paddingVertical: space.md }}>{t("board.trashEmpty")}</Text>}
      </> : null}

      <Spacer />
      <Button theme={theme} label={t("spacePanelUi.close")} onPress={onClose} />
    </Modal.Content>
  </Modal>;
}
