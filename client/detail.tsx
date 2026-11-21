import { t } from "../shared/text";
import { currentLanguage } from "../shared/i18n";
import { useRpc } from "@getpaseo/plugin/client";
import { useQuery } from "@tanstack/react-query";
import type { PluginTheme } from "@getpaseo/plugin";
import { useEffect, useState } from "react";
import { Modal, Icon } from "@getpaseo/plugin/client/react-native";
import { Pressable, Text, View } from "react-native";
import { readHistoryRpc, type BoardItem, type BoardProject } from "../shared/board";
import { Banner, Button, Chip, Divider, IconButton, Spacer, fontSize, hairline, radius, space, toneColor } from "./kit";
import { DueBadge, MARK_HUES, NEXT_STATUS, NoteMeta, StatusSegmented, StatusToggle, TagChips, shortDay, type NoteActions } from "./ui";
import { LaunchHistory, type LaunchLinks } from "./launch-ui";
import { MediaPicture, NoteBody, type MediaImage } from "./media";
import { NoteFiles } from "./files";

const STEP_ORDER: Record<BoardItem["status"], number> = { doing: 0, todo: 1, done: 2 };

/** 一键发送 for a prompt in the detail: whether it is on, and turning it on or off. */
export interface QuickToggle { on: boolean; template: boolean; toggle(): void }

/**
 * Full text and every action of one note: the detail sheet on the board and phones, the right pane of list views.
 * Frequent actions come first (开始处理 / 复制 / 编辑, status); pin, priority and delete sit on a quieter second row.
 */
export function NoteDetail({ theme, item, project, actions, busy, compact, hostId, onPurge, onRestoreVersion, onRepairHistory, quick, launches, subtasks, parent, onAddSubtask, onOpenSubtask }: { theme: PluginTheme; item: BoardItem; project: Pick<BoardProject, "id" | "name" | "path" | "retired">; actions: NoteActions; busy: boolean; compact: boolean; hostId: string; onPurge?: () => void; onRestoreVersion?: (revision: number) => void; onRepairHistory?: (revision: number) => Promise<boolean>; quick?: QuickToggle; launches?: LaunchLinks;
  /** A task's subtasks, in board order; the parent task when this note is one of its steps. */
  subtasks?: readonly BoardItem[]; parent?: BoardItem | null; onAddSubtask?: () => void; onOpenSubtask?: (item: BoardItem) => void }) {
  const { colors } = theme, trashed = item.deletedAt !== null, grow = compact, high = item.priority === "high";
  const [historyOpen, setHistoryOpen] = useState(false);
  const [previewRevision, setPreviewRevision] = useState<number | null>(null);
  const [repairRevision, setRepairRevision] = useState<number | null>(null);
  const [imagePreview, setImagePreview] = useState<MediaImage | null>(null);
  useEffect(() => { setRepairRevision(null); }, [item.id, item.revision]);
  const loadHistory = useRpc(readHistoryRpc);
  const history = useQuery({ queryKey: ["project-notes", "history", hostId, item.projectId, item.id, item.revision],
    queryFn: () => loadHistory({ projectId: item.projectId, itemId: item.id }), enabled: historyOpen,
    retry: false, staleTime: 30_000, refetchOnWindowFocus: false });
  const versions = history.data?.versions ?? [];
  const preview = versions.find(version => version.revision === previewRevision);
  const start = <Button key="start" theme={theme} label={t("detail.start")} icon="Play" variant={item.kind === "prompt" ? "secondary" : "primary"} tone={item.kind === "prompt" ? "info" : undefined} grow={grow} onPress={() => actions.start(item)} />;
  const copy = <Button key="copy" theme={theme} label={t("detail.copy")} icon="Copy" variant={item.kind === "prompt" && !trashed ? "primary" : "secondary"} grow={grow} onPress={() => actions.copy(item)} />;
  const edit = <Button key="edit" theme={theme} label={t("detail.edit")} icon="Pencil" grow={grow} disabled={busy} onPress={() => actions.edit(item)} />;
  const primaryRow = trashed ? [<Button key="restore" theme={theme} label={t("detail.restore")} icon="RotateCcw" variant="primary" grow={grow} busy={busy} onPress={() => actions.restore(item)} />, copy]
    : item.kind === "prompt" ? [copy, edit, start] : [start, edit, copy];
  return <View style={{ gap: space.lg }}>
    <View style={{ gap: space.xs + 2 }}>
      <Text selectable style={{ color: colors.foreground, fontSize: fontSize.heading, lineHeight: 26, fontWeight: "600" }}>{item.title}</Text>
      <NoteMeta theme={theme} item={item} project={project} />
    </View>
    {item.kind === "task" && !trashed ? <StatusSegmented theme={theme} value={item.status} onChange={status => { if (status !== item.status && !busy) actions.status(item, status); }} /> : null}
    {parent ? <Pressable accessibilityRole="button" accessibilityLabel={t("subtasks.openParent", { title: parent.title })} onPress={() => onOpenSubtask?.(parent)}
      style={state => ({ flexDirection: "row", alignItems: "center", gap: space.sm, alignSelf: "flex-start", paddingVertical: space.xs, paddingHorizontal: space.sm, borderRadius: radius.sm,
        backgroundColor: (state as { hovered?: boolean }).hovered ? theme.colors.surface2 : "transparent" })}>
      <Icon name="CornerUpLeft" size={13} color={colors.foregroundMuted} />
      <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: fontSize.small }}>{t("subtasks.parentLabel", { title: parent.title })}</Text>
    </Pressable> : null}
    {item.kind === "task" && !trashed ? <View style={{ gap: space.sm }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
        <Icon name="ListTree" size={14} color={colors.foregroundMuted} />
        <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "500" }}>{t("subtasks.title")}{subtasks?.length ? ` · ${subtasks.filter(child => child.status === "done").length}/${subtasks.length}` : ""}</Text>
        <Spacer />
        {onAddSubtask ? <Button theme={theme} label={t("subtasks.add")} icon="Plus" size="sm" variant="secondary" disabled={busy} accessibilityLabel={t("subtasks.addTitle", { title: item.title })} onPress={onAddSubtask} /> : null}
      </View>
      {subtasks?.length ? <View style={{ gap: space.xs, borderWidth: hairline, borderColor: colors.border, borderRadius: radius.md, overflow: "hidden" }}>
        {[...subtasks].sort((a, b) => STEP_ORDER[a.status] - STEP_ORDER[b.status] || a.updatedAt.localeCompare(b.updatedAt)).map(child =>
          <View key={child.id} style={{ flexDirection: "row", alignItems: "center", gap: space.sm, paddingVertical: space.sm, paddingHorizontal: space.sm, borderTopWidth: hairline, borderTopColor: colors.border, opacity: child.status === "done" ? 0.72 : 1 }}>
            <StatusToggle theme={theme} item={child} disabled={busy} onPress={() => actions.status(child, NEXT_STATUS[child.status])} />
            <Pressable style={{ flex: 1, minWidth: 0 }} accessibilityRole="button" onPress={() => onOpenSubtask?.(child)}>
              <Text numberOfLines={2} style={{ color: child.status === "done" ? colors.foregroundMuted : colors.foreground, fontSize: fontSize.body, textDecorationLine: child.status === "done" ? "line-through" : "none" }}>{child.title}</Text>
            </Pressable>
            <Icon name="ChevronRight" size={14} color={colors.foregroundMuted} />
          </View>)}
      </View> : <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small, lineHeight: 19 }}>{t("subtasks.empty")}</Text>}
    </View> : null}
    {!trashed ? <View style={{ flexDirection: "row", flexWrap: "wrap", columnGap: space.xl, rowGap: space.md }}>
      <View style={{ gap: space.xs }}>
        <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "500" }}>{t("detail.due")}</Text>
        {item.due ? <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs + 2 }}>
          <DueBadge theme={theme} item={item} />
          <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small, fontVariant: ["tabular-nums"] }}>{shortDay(item.due)}</Text>
        </View> : <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small }}>{t("detail.dueNone")}</Text>}
      </View>
      <View style={{ gap: space.xs, flexShrink: 1, minWidth: 0 }}>
        <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "500" }}>{t("detail.tags")}</Text>
        {item.tags?.length ? <TagChips theme={theme} tags={item.tags} max={12} /> : <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small }}>{t("detail.tagsNone")}</Text>}
      </View>
    </View> : null}
    <View style={{ gap: space.md }}>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>{primaryRow}</View>
      {!trashed ? <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.sm }}>
        {/* Colored only while on, so off reads as off. */}
        <Chip theme={theme} icon="Pin" label={item.pinned ? t("detail.pinned") : t("detail.pin")} selected={item.pinned} tone={item.pinned ? MARK_HUES.pinned : undefined} onPress={() => { if (!busy) actions.update(item, { pinned: !item.pinned }); }} />
        <Chip theme={theme} icon="Flag" label={high ? t("detail.priority") : t("detail.markPriority")} selected={high} tone={high ? MARK_HUES.high : undefined} onPress={() => { if (!busy) actions.update(item, { priority: high ? "normal" : "high" }); }} />
        {quick && item.kind === "prompt" ? <Chip theme={theme} icon="Zap" label={quick.on ? t("detail.quickOn") : t("detail.quickOff")} selected={quick.on} tone={quick.on ? "violet" : undefined} onPress={() => { if (!busy) quick.toggle(); }} /> : null}
        <Spacer />
        {/* A red glyph, not a red button: deleting only moves the note to 回收站, and 重点 already uses red here. */}
        <IconButton theme={theme} icon="Trash2" label={t("detail.delete")} tone="danger" disabled={busy} onPress={() => actions.remove(item)} />
      </View> : null}
      {trashed && onPurge ? <Button theme={theme} label={t("detail.purge")} icon="Trash2" tone="danger" disabled={busy} onPress={onPurge} /> : null}
      {quick?.on && item.kind === "prompt" && !trashed ? <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 17 }}>{quick.template ? t("detail.quickTemplateHint") : t("detail.quickHint")}</Text> : null}
    </View>
    {launches ? <LaunchHistory theme={theme} links={launches} itemId={item.id} hostId={hostId} /> : null}
    <Divider theme={theme} />
    {item.body ? <NoteBody theme={theme} body={item.body} hostId={hostId} onOpenImage={setImagePreview} />
      : <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small }}>{t("detail.noBody")}</Text>}
    <NoteFiles theme={theme} body={item.body} hostId={hostId} />
    {item.historyCount ? <View style={{ gap: space.sm }}>
      <Button theme={theme} label={historyOpen ? t("detail.collapseHistory") : t("detail.historySummary", { count: item.historyCount })} icon="History" onPress={() => setHistoryOpen(value => !value)} />
      {historyOpen ? <>
        {history.isPending ? <Text style={{ color: colors.foregroundMuted }}>{t("detail.loadingHistory")}</Text> : null}
        {history.isError ? <Banner theme={theme} tone="danger" message={history.error.message} action={{ label: t("detail.retry"), onPress: () => void history.refetch() }} /> : null}
        {history.data?.missing ? <View style={{ gap: space.sm }}>
          <Banner theme={theme} tone="warning" message={t("detail.missingHistory", { count: history.data.missingCount })} />
          {onRepairHistory ? repairRevision === null ? <Button theme={theme} label={t("detail.discardMissing")} icon="History" tone="warning" disabled={busy} onPress={() => setRepairRevision(history.data!.itemRevision)} />
            : <View style={{ gap: space.sm }}>
              <Banner theme={theme} tone="warning" message={t("detail.discardWarning")} />
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
                <Button theme={theme} label={t("detail.cancelDiscard")} disabled={busy} onPress={() => setRepairRevision(null)} />
                <Button theme={theme} label={t("detail.confirmDiscard")} tone="warning" busy={busy} onPress={() => { void onRepairHistory(repairRevision).then(done => { if (done) setRepairRevision(null); }); }} />
              </View>
            </View> : null}
        </View> : null}
        <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small }}>{t("detail.restoreHint")}</Text>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>{[...versions].reverse().map(version => <Chip key={version.revision} theme={theme} tone="violet" selected={previewRevision === version.revision}
          label={t("detail.revision", { revision: version.revision })} onPress={() => setPreviewRevision(version.revision)} />)}</View>
        {preview ? <View style={{ padding: space.md, gap: space.sm, borderWidth: 1, borderColor: toneColor(theme, "violet", "line"), borderRadius: 12 }}>
          <Text style={{ color: colors.foreground, fontSize: fontSize.body, fontWeight: "600" }}>{preview.title}</Text>
          <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small }}>{new Date(preview.updatedAt).toLocaleString(currentLanguage())}</Text>
          <Text selectable style={{ color: colors.foreground, fontSize: fontSize.content }}>{preview.body || t("detail.noBody")}</Text>
          {!trashed && onRestoreVersion ? <Button theme={theme} label={t("detail.restoreRevision", { revision: preview.revision })} icon="RotateCcw" tone="success" busy={busy} disabled={history.data?.missing} onPress={() => onRestoreVersion(preview.revision)} /> : null}
        </View> : null}
      </> : null}
    </View> : null}
    <Modal title={imagePreview ? t("detail.imageOpen") : ""} open={imagePreview !== null} onOpenChange={open => { if (!open) setImagePreview(null); }}>
      <Modal.Content contentContainerStyle={{ padding: space.md, gap: space.md }}>
        {imagePreview ? <MediaPicture image={imagePreview} /> : null}
        <Button theme={theme} label={t("detail.imageClose")} onPress={() => setImagePreview(null)} />
      </Modal.Content>
    </Modal>
  </View>;
}
