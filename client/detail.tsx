import { t } from "../shared/text";
import { currentLanguage } from "../shared/i18n";
import { useRpc } from "@getpaseo/plugin/client";
import { useQuery } from "@tanstack/react-query";
import type { PluginTheme } from "@getpaseo/plugin";
import { useEffect, useState } from "react";
import { Modal, Icon } from "@getpaseo/plugin/client/react-native";
import { Pressable, Text, TextInput, View } from "react-native";
import { readHistoryRpc, type BoardItem, type BoardProject } from "../shared/board";
import { Banner, Button, Chip, Divider, IconButton, Spacer, fontSize, hairline, radius, space, toneColor } from "./kit";
import { DueBadge, MARK_HUES, NoteMeta, StatusSegmented, TagChips, WORK_TYPES, WORK_TYPE_LABELS, WORK_TYPE_TONES, WorkTypeBadge, workTypeOf, shortDay, type NoteActions } from "./ui";
import { LaunchHistory, type LaunchLinks } from "./launch-ui";
import { MediaPicture, NoteBody, type MediaImage } from "./media";
import { NoteFiles } from "./files";

/** A stable UUID for a checklist row; Hermes has no crypto.randomUUID, so fall back to Math.random there. */
function checklistId(): string {
  const crypto = (globalThis as { crypto?: { randomUUID?: () => string; getRandomValues?: (values: Uint8Array) => void } }).crypto;
  if (crypto?.randomUUID) return crypto.randomUUID();
  const bytes = new Uint8Array(16);
  if (crypto?.getRandomValues) crypto.getRandomValues(bytes); else for (let index = 0; index < 16; index++) bytes[index] = Math.floor(Math.random() * 256);
  bytes[6] = (bytes[6]! & 0x0f) | 0x40; bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = [...bytes].map(value => value.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** 一键发送 for a prompt in the detail: whether it is on, and turning it on or off. */
export interface QuickToggle { on: boolean; template: boolean; toggle(): void }

/**
 * Full text and every action of one note: the detail sheet on the board and phones, the right pane of list views.
 * Frequent actions come first (开始处理 / 复制 / 编辑, status); pin, priority and delete sit on a quieter second row.
 */
export function NoteDetail({ theme, item, project, actions, busy, compact, hostId, onPurge, onRestoreVersion, onRepairHistory, quick, launches, poolName, moduleName, pools, modules, onFiling, hideStart = false }: { theme: PluginTheme; item: BoardItem; project: Pick<BoardProject, "id" | "name" | "path" | "retired">; actions: NoteActions; busy: boolean; compact: boolean; hostId: string; onPurge?: () => void; onRestoreVersion?: (revision: number) => void; onRepairHistory?: (revision: number) => Promise<boolean>; quick?: QuickToggle; launches?: LaunchLinks;
  /** Where the task is filed, and the tree to move it in. */
  poolName?: string; moduleName?: string | null; pools?: readonly { id: string; name: string }[]; modules?: readonly { id: string; poolId: string; name: string }[]; onFiling?: (poolId: string, moduleId: string | null) => void;
  /** The phone layout has its own sticky action bar, so the inline start button would be a duplicate. */
  hideStart?: boolean }) {
  const { colors } = theme, trashed = item.deletedAt !== null, grow = compact, high = item.priority === "high";
  const [historyOpen, setHistoryOpen] = useState(false);
  const [previewRevision, setPreviewRevision] = useState<number | null>(null);
  const [repairRevision, setRepairRevision] = useState<number | null>(null);
  const [imagePreview, setImagePreview] = useState<MediaImage | null>(null);
  const [filingOpen, setFilingOpen] = useState(false);
  const [stepText, setStepText] = useState("");
  useEffect(() => { setRepairRevision(null); }, [item.id, item.revision]);
  const loadHistory = useRpc(readHistoryRpc);
  const history = useQuery({ queryKey: ["project-notes", "history", hostId, item.projectId, item.id, item.revision],
    queryFn: () => loadHistory({ projectId: item.projectId, itemId: item.id }), enabled: historyOpen,
    retry: false, staleTime: 30_000, refetchOnWindowFocus: false });
  const versions = history.data?.versions ?? [];
  const preview = versions.find(version => version.revision === previewRevision);
  const addStep = () => {
    const text = stepText.trim();
    if (!text || busy) return;
    const checklist = [...(item.checklist ?? []), { id: checklistId(), text, done: false }];
    setStepText("");
    actions.update(item, { checklist });
  };
  const start = <Button key="start" theme={theme} label={t("detail.start")} icon="Play" variant={item.kind === "prompt" ? "secondary" : "primary"} tone={item.kind === "prompt" ? "info" : undefined} grow={grow} onPress={() => actions.start(item)} />;
  const copy = <Button key="copy" theme={theme} label={t("detail.copy")} icon="Copy" variant={item.kind === "prompt" && !trashed ? "primary" : "secondary"} grow={grow} onPress={() => actions.copy(item)} />;
  const edit = <Button key="edit" theme={theme} label={t("detail.edit")} icon="Pencil" grow={grow} disabled={busy} onPress={() => actions.edit(item)} />;
  const primaryRow = trashed ? [<Button key="restore" theme={theme} label={t("detail.restore")} icon="RotateCcw" variant="primary" grow={grow} busy={busy} onPress={() => actions.restore(item)} />, copy]
    : item.kind === "prompt" ? [copy, edit, start] : hideStart ? [edit, copy] : [start, edit, copy];
  return <View style={{ gap: space.lg }}>
    <View style={{ gap: space.xs + 2 }}>
      <Text selectable style={{ color: colors.foreground, fontSize: fontSize.heading, lineHeight: 26, fontWeight: "600" }}>{item.title}</Text>
      <NoteMeta theme={theme} item={item} project={project} />
    </View>
    {item.kind === "task" && !trashed ? <StatusSegmented theme={theme} value={item.status} onChange={status => { if (status !== item.status && !busy) actions.status(item, status); }} /> : null}
    {item.kind === "task" && !trashed ? <>
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.xs + 2 }}>
        {WORK_TYPES.map(type => <Chip key={type} theme={theme} label={WORK_TYPE_LABELS[type]} selected={workTypeOf(item) === type}
          tone={WORK_TYPE_TONES[type]} onPress={() => { if (!busy && workTypeOf(item) !== type) actions.update(item, { workType: type }); }} />)}
      </View>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, flexWrap: "wrap" }}>
        <Icon name="FolderTree" size={14} color={colors.foregroundMuted} />
        <Text numberOfLines={1} style={{ flexShrink: 1, color: colors.foregroundMuted, fontSize: fontSize.small }}>
          {poolName ?? t("board.unnamedProject")}{" / "}{moduleName ?? t("checklist.ungrouped")}
        </Text>
        <Spacer />
        {onFiling ? <Button theme={theme} label={t("detail.move")} icon="FolderInput" size="sm" variant="ghost" disabled={busy} onPress={() => setFilingOpen(true)} /> : null}
      </View>
      <View style={{ gap: space.sm }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
          <Icon name="ListChecks" size={14} color={colors.foregroundMuted} />
          <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "500" }}>
            {t("checklist.title", { done: (item.checklist ?? []).filter(step => step.done).length, total: (item.checklist ?? []).length })}
          </Text>
        </View>
        {(item.checklist ?? []).length ? <View style={{ gap: 2 }}>
          {(item.checklist ?? []).map(step => <View key={step.id} style={{ flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: 34 }}>
            <Pressable accessibilityRole="checkbox" accessibilityState={{ checked: step.done }} accessibilityLabel={step.text} disabled={busy}
              onPress={() => actions.update(item, { checklist: (item.checklist ?? []).map(value => value.id === step.id ? { ...value, done: !value.done } : value) })}
              style={{ width: 20, height: 20, borderRadius: 6, borderWidth: 1.5, alignItems: "center", justifyContent: "center",
                borderColor: step.done ? toneColor(theme, "success", "mark") : colors.border, backgroundColor: step.done ? toneColor(theme, "success", "mark") : "transparent" }}>
              {step.done ? <Icon name="Check" size={13} color={colors.surface0} /> : null}
            </Pressable>
            <Text style={{ flex: 1, color: step.done ? colors.foregroundMuted : colors.foreground, fontSize: fontSize.body, textDecorationLine: step.done ? "line-through" : "none" }}>{step.text}</Text>
            <IconButton theme={theme} icon="X" size="sm" label={t("checklist.remove", { text: step.text })} disabled={busy}
              onPress={() => actions.update(item, { checklist: (item.checklist ?? []).filter(value => value.id !== step.id) })} />
          </View>)}
        </View> : <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small }}>{t("checklist.empty")}</Text>}
        {(item.checklist ?? []).length < 50 ? <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
          <TextInput value={stepText} onChangeText={setStepText} editable={!busy} maxLength={200} placeholder={t("checklist.placeholder")} onSubmitEditing={addStep}
            style={{ flex: 1, minHeight: 36, paddingHorizontal: space.sm, borderRadius: radius.sm, borderWidth: hairline, borderColor: colors.border, color: colors.foreground, backgroundColor: colors.surface1 }} />
          <Button theme={theme} label={t("checklist.add")} icon="Plus" size="sm" disabled={busy || !stepText.trim()} onPress={addStep} />
        </View> : null}
      </View>
    </> : null}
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
    <Modal title={t("detail.move")} open={filingOpen} onOpenChange={setFilingOpen}>
      <Modal.Content contentContainerStyle={{ padding: space.lg, gap: space.xs }}>
        {pools?.map(pool => <View key={pool.id} style={{ gap: 2 }}>
          <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "600", paddingTop: space.sm }}>{pool.name}</Text>
          <Pressable accessibilityRole="button" onPress={() => { onFiling?.(pool.id, null); setFilingOpen(false); }}
            style={{ paddingVertical: space.sm, paddingHorizontal: space.sm, borderRadius: radius.sm, backgroundColor: colors.surface2 }}>
            <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.body }}>{t("checklist.ungrouped")}</Text>
          </Pressable>
          {modules?.filter(module => module.poolId === pool.id).map(module => <Pressable key={module.id} accessibilityRole="button" onPress={() => { onFiling?.(pool.id, module.id); setFilingOpen(false); }}
            style={{ paddingVertical: space.sm, paddingHorizontal: space.sm, borderRadius: radius.sm, backgroundColor: module.id === item.moduleId ? toneColor(theme, "info", "soft") : "transparent" }}>
            <Text style={{ color: colors.foreground, fontSize: fontSize.body }}>{module.name}</Text>
          </Pressable>)}
        </View>)}
      </Modal.Content>
    </Modal>
    <Modal title={imagePreview ? t("detail.imageOpen") : ""} open={imagePreview !== null} onOpenChange={open => { if (!open) setImagePreview(null); }}>
      <Modal.Content contentContainerStyle={{ padding: space.md, gap: space.md }}>
        {imagePreview ? <MediaPicture image={imagePreview} /> : null}
        <Button theme={theme} label={t("detail.imageClose")} onPress={() => setImagePreview(null)} />
      </Modal.Content>
    </Modal>
  </View>;
}
