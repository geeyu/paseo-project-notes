import { t } from "../shared/text";
import { currentLanguage } from "../shared/i18n";
import { Icon, Modal } from "@getpaseo/plugin/client/react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { useEffect, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { BoardItem } from "../shared/board";
import type { SpacePanelSpace } from "../shared/spaces";
import { Banner, Button, Chip, Divider, Spacer, fontSize, hairline, radius, relativeTime, space } from "./kit";
import { ArchiveTabs, StatusGlyph, itemKey, type ArchiveTab, type NoteActions } from "./ui";
import type { LaunchLinks } from "./launch-ui";
import { primaryLaunch, launchEntries } from "./launch-status";
import { DesignLine, useDesignStatus } from "./design";
import { pageRole, spaceLogReason, spaceOfNote, useSpaceConfig, useSpacePanelQuery } from "./space-panel";

/**
 * 归档与回收站: completed tasks with their Space linkage, the recycle bin (restore / purge), and the shared Space
 * archive log from `spaces.json.log`. Read-only derivation: status is never written here except by task actions.
 */
export function ArchivePanel({ theme, hostId, open, onClose, initialTab = "done", items, poolLabel, moduleLabel, actions, busyKey, launches, onOpenDesign, onPurge, onOpenItem, onEmptyTrash }: {
  theme: PluginTheme; hostId?: string; open: boolean; onClose(): void; initialTab?: ArchiveTab;
  items: readonly BoardItem[];
  poolLabel(item: BoardItem): string; moduleLabel(item: BoardItem): string | null;
  actions: NoteActions; busyKey?: string | null;
  launches?: LaunchLinks;
  onOpenDesign?: (itemId: string) => void;
  onPurge?: (item: BoardItem) => void;
  onOpenItem?: (item: BoardItem) => void;
  onEmptyTrash?: () => void;
}) {
  const { colors } = theme;
  const [tab, setTab] = useState<ArchiveTab>(initialTab);
  useEffect(() => { if (open) setTab(initialTab); }, [open, initialTab]);
  const [purgeTarget, setPurgeTarget] = useState<BoardItem | null>(null);
  const [confirmEmpty, setConfirmEmpty] = useState(false);
  const spacePanel = useSpacePanelQuery(hostId ?? "", open);
  const spaceConfig = useSpaceConfig(hostId ?? "", open);
  const spaces = spacePanel.data?.spaces ?? [];
  const log = spacePanel.data?.log ?? [];
  const doneItems = useMemo(() => items.filter(item => item.kind === "task" && item.status === "done" && item.deletedAt === null)
    .sort((a, b) => (b.completedAt ?? b.updatedAt).localeCompare(a.completedAt ?? a.updatedAt)), [items]);
  const trashItems = useMemo(() => items.filter(item => item.deletedAt !== null).sort((a, b) => (b.deletedAt ?? "").localeCompare(a.deletedAt ?? "")), [items]);
  const designs = useDesignStatus(hostId ?? "", doneItems.slice(0, 50).map(item => item.id));
  const mode = spaceConfig?.mode ?? "per-pool";

  const openSession = (item: BoardItem) => {
    if (!launches?.directory) return;
    const entry = primaryLaunch(launchEntries(launches.directory, item.id, launches.records(item.id)));
    if (entry?.agentId) launches.open?.(entry.agentId);
  };
  const linkage = (item: BoardItem, space: SpacePanelSpace | undefined) => {
    const pages = space?.pages.filter(page => page.itemId === item.id) ?? [];
    const design = pages.filter(page => pageRole(page) === "design").length;
    const implement = pages.length - design;
    const parts = [t("archivePage.pagesSummary", { implement, design })];
    if (space) {
      const others = space.tasks.filter(task => task.itemId !== item.id && task.active).length;
      parts.push(space.entry.state === "active"
        ? t("archivePage.spaceStillActive", { title: space.entry.title || space.entry.key, count: others })
        : t("archivePage.spaceArchived", { title: space.entry.title || space.entry.key }));
    } else {
      parts.push(t("archivePage.noSpace"));
    }
    return parts.join(t("ui.metaSeparator"));
  };

  const doneRow = (item: BoardItem) => {
    const bound = spaceOfNote(spaces, mode, item);
    const busy = busyKey === itemKey(item);
    const design = designs[item.id] ?? null;
    return <View key={itemKey(item)} style={{ gap: space.xs + 2, padding: space.sm + 2, borderRadius: radius.md, borderWidth: hairline, borderColor: colors.border, backgroundColor: colors.surface1 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
        <Pressable accessibilityRole="button" accessibilityLabel={item.title} style={{ flex: 1, minWidth: 0 }} onPress={() => onOpenItem?.(item)}>
          <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: fontSize.body, fontWeight: "600" }}>{item.title}</Text>
        </Pressable>
        <Chip theme={theme} label={t("ui.done")} tone="success" selected onPress={() => undefined} />
      </View>
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.xs + 2 }}>
        <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{[poolLabel(item), moduleLabel(item)].filter(Boolean).join(t("taxonomyUi.pathSeparator"))}</Text>
        <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{t("ui.metaSeparator")}</Text>
        <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontVariant: ["tabular-nums"] }}>{item.completedAt ? new Date(item.completedAt).toLocaleString(currentLanguage()) : relativeTime(item.updatedAt)}</Text>
        {bound ? <>
          <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{t("ui.metaSeparator")}</Text>
          <Chip theme={theme} label={bound.entry.title || bound.entry.key} tone={bound.entry.state === "active" ? "success" : "neutral"} onPress={() => undefined} />
        </> : null}
        <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{t("ui.metaSeparator")}</Text>
        <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{linkage(item, bound)}</Text>
      </View>
      {design ? <DesignLine theme={theme} status={design} onOpen={onOpenDesign ? () => onOpenDesign(item.id) : undefined} /> : null}
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
        <Button theme={theme} label={t("archivePage.reopen")} icon="RotateCcw" size="sm" disabled={busy} onPress={() => actions.status(item, "todo")} />
        <Button theme={theme} label={t("archivePage.openSession")} icon="ArrowUpRight" size="sm" disabled={!launches?.open} onPress={() => openSession(item)} />
        {design ? <Button theme={theme} label={t("archivePage.openDesign")} icon="Frame" size="sm" onPress={() => onOpenDesign?.(item.id)} /> : null}
        <Button theme={theme} label={t("archivePage.toTrash")} icon="Trash2" size="sm" variant="ghost" disabled={busy} onPress={() => actions.remove(item)} />
      </View>
    </View>;
  };

  const trashRow = (item: BoardItem) => {
    const busy = busyKey === itemKey(item);
    return <View key={itemKey(item)} style={{ gap: space.xs + 2, padding: space.sm + 2, borderRadius: radius.md, borderWidth: 1, borderStyle: "dashed", borderColor: colors.border, backgroundColor: colors.surface1 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
        {item.kind === "task" ? <StatusGlyph theme={theme} status={item.status} size={14} /> : <Icon name={item.kind === "prompt" ? "Quote" : "Lightbulb"} size={14} color={colors.foregroundMuted} />}
        <Pressable accessibilityRole="button" accessibilityLabel={item.title} style={{ flex: 1, minWidth: 0 }} onPress={() => onOpenItem?.(item)}>
          <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: fontSize.body, fontWeight: "500" }}>{item.title}</Text>
        </Pressable>
      </View>
      <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>
        {t("archivePage.trashedAt", { time: item.deletedAt ? new Date(item.deletedAt).toLocaleString(currentLanguage()) : "" })}
      </Text>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
        <Button theme={theme} label={t("archivePage.restore")} icon="RotateCcw" size="sm" tone="success" disabled={busy}
          accessibilityLabel={t("ui.restoreTitle", { title: item.title })} onPress={() => actions.restore(item)} />
        <Button theme={theme} label={t("archivePage.purge")} icon="Trash2" size="sm" tone="danger" disabled={busy} onPress={() => setPurgeTarget(item)} />
      </View>
    </View>;
  };

  const logRows = useMemo(() => [...log].map((entry, index) => ({ entry, index })).reverse(), [log]);

  return <Modal title={t("archivePage.title")} open={open} onOpenChange={value => { if (!value) onClose(); }}>
    <Modal.Content contentContainerStyle={{ padding: space.lg, gap: space.md }}>
      <ArchiveTabs theme={theme} value={tab} onChange={setTab} counts={{ done: doneItems.length, trash: trashItems.length, log: log.length }} />
      {spacePanel.isError ? <Banner theme={theme} tone="warning" message={t("archivePage.spacePanelUnavailable", { error: spacePanel.error.message })} action={{ label: t("board.retry"), onPress: () => void spacePanel.refetch() }} /> : null}
      {tab === "done" ? <>
        {doneItems.length ? doneItems.slice(0, 100).map(doneRow) : <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small, paddingVertical: space.md }}>{t("archivePage.doneEmpty")}</Text>}
      </> : null}
      {tab === "trash" ? <>
        {trashItems.length ? <>
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
            <Text style={{ flex: 1, minWidth: 0, color: colors.foregroundMuted, fontSize: fontSize.small }}>{t("archivePage.trashHint")}</Text>
            {onEmptyTrash ? <Button theme={theme} label={t("board.emptyTrash")} icon="Trash2" tone="danger" size="sm" disabled={!trashItems.length} onPress={() => setConfirmEmpty(true)} /> : null}
          </View>
          {confirmEmpty ? <View style={{ gap: space.xs, padding: space.sm, borderRadius: radius.md, borderWidth: hairline, borderColor: colors.border, backgroundColor: colors.surface1 }}>
            <Banner theme={theme} tone="danger" message={t("board.emptyTrashWarning", { count: trashItems.length })} />
            <View style={{ flexDirection: "row", gap: space.sm }}>
              <Button theme={theme} label={t("board.cancel")} size="sm" onPress={() => setConfirmEmpty(false)} />
              <Button theme={theme} label={t("board.confirmPurge")} tone="danger" size="sm" onPress={() => { setConfirmEmpty(false); onEmptyTrash?.(); }} />
            </View>
          </View> : null}
          {trashItems.slice(0, 100).map(trashRow)}
        </> : <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small, paddingVertical: space.md }}>{t("board.trashEmpty")}</Text>}
      </> : null}
      {tab === "log" ? <>
        {logRows.length ? logRows.map(({ entry, index }) => <View key={`${entry.at}-${index}`} style={{ gap: 2, padding: space.sm + 2, borderRadius: radius.md, borderWidth: hairline, borderColor: colors.border, backgroundColor: colors.surface1 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
            <Icon name="Archive" size={14} color={colors.foregroundMuted} />
            <Text style={{ flex: 1, color: colors.foreground, fontSize: fontSize.small, fontWeight: "600" }}>{entry.key}</Text>
            <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontVariant: ["tabular-nums"] }}>{new Date(entry.at).toLocaleString(currentLanguage())}</Text>
          </View>
          <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small }}>
            {t("archivePage.logLine", { reason: spaceLogReason(entry.reason), count: entry.archivedPages })}
          </Text>
        </View>) : <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small, paddingVertical: space.md }}>{t("archivePage.logEmpty")}</Text>}
      </> : null}
      <Divider theme={theme} />
      <View style={{ gap: space.xs }}>
        <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "600" }}>{t("archivePage.policyTitle")}</Text>
        {([
          [t("archivePage.policyDoneTitle"), t("archivePage.policyDoneBody")],
          [t("archivePage.policyTrashTitle"), t("archivePage.policyTrashBody")],
          [t("archivePage.policySpaceTitle"), t("archivePage.policySpaceBody")],
          [t("archivePage.policyDesignTitle"), t("archivePage.policyDesignBody")],
        ] as const).map(([title, body]) => <View key={title} style={{ gap: 2, padding: space.sm, borderRadius: radius.sm, backgroundColor: colors.surface1 }}>
          <Text style={{ color: colors.foreground, fontSize: fontSize.small, fontWeight: "600" }}>{title}</Text>
          <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 17 }}>{body}</Text>
        </View>)}
      </View>
      <Spacer />
      <Button theme={theme} label={t("spacePanelUi.close")} onPress={onClose} />
    </Modal.Content>
    <Modal title={t("archivePage.purgeConfirmTitle")} open={purgeTarget !== null} onOpenChange={value => { if (!value) setPurgeTarget(null); }}>
      <Modal.Content contentContainerStyle={{ padding: space.xl, gap: space.md }}>
        <Banner theme={theme} tone="danger" message={purgeTarget ? t("board.purgeWarning", { title: purgeTarget.title }) : ""} />
        <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small }}>{t("archivePage.purgeHint")}</Text>
        <View style={{ flexDirection: "row", gap: space.md }}>
          <Button theme={theme} label={t("board.cancel")} grow onPress={() => setPurgeTarget(null)} />
          <Button theme={theme} label={t("board.confirmPurge")} icon="Trash2" tone="danger" variant="secondary" grow onPress={() => { const target = purgeTarget; setPurgeTarget(null); if (target) onPurge?.(target); }} />
        </View>
      </Modal.Content>
    </Modal>
  </Modal>;
}
