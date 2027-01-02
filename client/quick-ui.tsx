import { t } from "../shared/text";
import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { Text, View } from "react-native";
import type { BoardItem } from "../shared/board";
import { promptsReadRpc, type PromptItem } from "../shared/prompts";
import { QUICK_LIMIT, QUICK_PILL_LIMIT, pillLabel, quickRef, type QuickEntry } from "../shared/quick";
import { AdaptiveModal, Badge, Banner, Button, EmptyState, IconButton, cardElevation, fontSize, hairline, iconSize, radius, space, toneColor } from "./kit";
import { queryKeys } from "./queries/keys";
import { entryFor, isTemplate, promptEntryFor, quickChanges, quickCorrections, quickCorrectionsFromPrompts, useQuickList, useQuickSave } from "./quick-changes";

export { entryFor, isTemplate, promptEntryFor, quickChanges, quickCorrections, quickCorrectionsFromPrompts, useQuickList, useQuickSave };

/** A pill as the composer draws it, for the strip and the manager's preview. */
function PillPreview({ theme, label, icon = "Zap" }: { theme: PluginTheme; label: string; icon?: string }) {
  return <View style={{ flexDirection: "row", alignItems: "center", gap: 5, flexShrink: 1, minWidth: 0, maxWidth: 200, height: 24, paddingHorizontal: space.sm, borderRadius: radius.full, borderWidth: hairline,
    borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 }}>
    <View style={{ flexShrink: 0 }}><Icon name={icon} size={iconSize.sm} color={toneColor(theme, "accent", "mark")} /></View>
    <Text numberOfLines={1} style={{ flexShrink: 1, color: theme.colors.foreground, fontSize: fontSize.meta }}>{label}</Text>
  </View>;
}

/** How the composer shows the list: up to three pills, or one menu pill for more. */
function PillRow({ theme, shown }: { theme: PluginTheme; shown: readonly QuickEntry[] }) {
  if (shown.length > QUICK_PILL_LIMIT) return <PillPreview theme={theme} label={t("quick.menuPreview", { count: shown.length })} />;
  return <>{shown.map(entry => <PillPreview key={quickRef(entry)} theme={theme} label={pillLabel(entry.label || t("quick.untitled"))} icon={entry.template ? "Braces" : "Zap"} />)}</>;
}

/** Why an entry shows no pill (or opens a form), resolved against the PromptStore first then legacy board copy. */
function entryNotes(entry: QuickEntry, resolved: PromptItem | BoardItem | null | undefined): { label: string; tone: "accent" | "neutral" | "danger" }[] {
  const notes: { label: string; tone: "accent" | "neutral" | "danger" }[] = [];
  if (resolved === null) notes.push({ label: t("quick.missing"), tone: "danger" });
  else if (entry.hidden || (resolved && resolved.deletedAt !== null)) notes.push({ label: t("quick.hidden"), tone: "neutral" });
  if (entry.template) notes.push({ label: t("quick.template"), tone: "accent" });
  return notes;
}

type QuickManagerProps = {
  theme: PluginTheme; hostId?: string; compact?: boolean; open: boolean; onClose: () => void; entries: readonly QuickEntry[];
  /** Legacy board copy lookup: undefined when board is not loaded, null when missing. */
  find?: (entry: QuickEntry) => BoardItem | null | undefined;
  /** Optional preloaded decoupled PromptStore items. */
  prompts?: readonly PromptItem[];
  busy: boolean; error: string | null; onMove: (entry: QuickEntry, delta: number) => void; onRemove: (entry: QuickEntry) => void;
  /** Opens the underlying prompt note in the legacy board editor. */
  onEdit?: (entry: QuickEntry, item: BoardItem) => void;
  /** Opens the underlying PromptStore item in the decoupled prompt library editor. */
  onEditPrompt?: (prompt: PromptItem) => void;
};

/**
 * The list in pill order: move up or down, take off. Reads the decoupled `PromptStore` via `promptsReadRpc`
 * first (matching migrated entries by preserved UUID) and falls back to `find` for board-sourced callers.
 */
export function QuickManager(props: QuickManagerProps) {
  if (!props.open) return null;
  return <QuickManagerContent {...props} />;
}

function QuickManagerContent({ theme, hostId = "default", compact = false, open, onClose, entries, find, prompts: providedPrompts, busy, error, onMove, onRemove, onEdit, onEditPrompt }: QuickManagerProps) {
  const { colors } = theme, shown = entries.filter(entry => !entry.hidden);
  const resolvedHostId = hostId || "default";
  const [notice, setNotice] = useState<string | null>(null);
  const readPrompts = useRpc(promptsReadRpc);
  const promptStoreQuery = useQuery({
    queryKey: queryKeys.quickManagerPrompts(resolvedHostId),
    enabled: open && !providedPrompts,
    retry: false,
    staleTime: 10_000,
    refetchOnWindowFocus: false,
    queryFn: async () => {
      try {
        return await readPrompts({ includeDeleted: true });
      } catch {
        return null;
      }
    },
  });
  const promptById = useMemo(() => {
    const list = providedPrompts ?? promptStoreQuery.data?.prompts;
    if (!list) return null;
    const map = new Map<string, PromptItem>();
    for (const item of list) map.set(item.id, item);
    return map;
  }, [providedPrompts, promptStoreQuery.data?.prompts]);

  return <AdaptiveModal theme={theme} title={t("quick.managerTitle")} open={open} onOpenChange={value => { if (!value) onClose(); }} layer="MODAL" contentContainerStyle={{ padding: space.xl, gap: space.lg }}>
      <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small, lineHeight: 20 }}>{t("quick.managerHint", { count: QUICK_PILL_LIMIT })}</Text>
      {shown.length ? <View style={{ gap: space.xs + 2 }}>
        <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "600" }}>{t("quick.previewTitle")}</Text>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs + 2, maxWidth: "100%" }}><PillRow theme={theme} shown={shown} /></View>
      </View> : null}
      {error ? <Banner theme={theme} tone="danger" message={error} /> : null}
      {notice ? <Banner theme={theme} tone="warning" message={notice} onDismiss={() => setNotice(null)} /> : null}
      {entries.length ? <View testID="quick-manager-list" style={{ gap: space.sm }}>{entries.map((entry, index) => {
        const storePrompt = promptById ? (promptById.get(entry.itemId) ?? null) : undefined;
        const boardItem = find ? find(entry) : undefined;
        const resolved = storePrompt !== undefined && storePrompt !== null ? storePrompt : boardItem !== undefined ? boardItem : storePrompt;
        const notes = entryNotes(entry, resolved), title = (storePrompt?.title || entry.label) || t("quick.untitled");
        const edit = () => {
          if (storePrompt && storePrompt.deletedAt === null && onEditPrompt) {
            setNotice(null);
            onEditPrompt(storePrompt);
            return;
          }
          if (boardItem && onEdit) {
            setNotice(null);
            onEdit(entry, boardItem);
            return;
          }
          setNotice(t("quick.editUnavailable"));
        };
        const isHidden = entry.hidden || Boolean(storePrompt?.deletedAt);
        return <View key={quickRef(entry)} style={[{ gap: space.xs, paddingVertical: space.xs + 2, paddingLeft: space.md, paddingRight: space.xs, borderRadius: radius.lg, borderWidth: hairline,
          borderColor: isHidden ? colors.border : toneColor(theme, "accent", "line"), backgroundColor: colors.surface1, opacity: isHidden ? 0.75 : 1 }, cardElevation(theme)]}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
            <Text style={{ width: 18, color: colors.foregroundMuted, fontSize: fontSize.meta, fontVariant: ["tabular-nums"] }}>{index + 1}</Text>
            <View style={{ flexShrink: 0 }}><Icon name={entry.template ? "Braces" : "Zap"} size={iconSize.md} color={isHidden ? colors.foregroundMuted : toneColor(theme, "accent", "mark")} /></View>
            <View style={{ flexGrow: 1, flexShrink: 1, minWidth: 0, gap: 3 }}>
              <Text numberOfLines={2} style={{ color: colors.foreground, fontSize: fontSize.small, fontWeight: "500" }}>{title}</Text>
              {notes.length ? <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs }}>{notes.map(note => <Badge key={note.label} theme={theme} label={note.label} tone={note.tone} />)}</View> : null}
            </View>
            <IconButton theme={theme} icon="ArrowUp" size="sm" compact={compact} label={t("quick.moveUp", { title })} disabled={busy || index === 0} onPress={() => onMove(entry, -1)} />
            <IconButton theme={theme} icon="ArrowDown" size="sm" compact={compact} label={t("quick.moveDown", { title })} disabled={busy || index === entries.length - 1} onPress={() => onMove(entry, 1)} />
          </View>
          <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.xs + 2, paddingLeft: 18 + space.sm }}>
            {(onEditPrompt || onEdit) ? <Button theme={theme} label={t("quick.edit")} icon="Pencil" size="sm" compact={compact} variant="secondary" disabled={busy || isHidden} onPress={edit} /> : null}
            <Button theme={theme} label={t("quick.delete")} accessibilityLabel={t("quick.deleteTitle", { title })} icon="X" size="sm" compact={compact} variant="secondary" disabled={busy} onPress={() => onRemove(entry)} />
          </View>
        </View>;
      })}</View> : <EmptyState theme={theme} icon="Zap" tone="accent" title={t("quick.emptyTitle")} message={t("quick.emptyMessage")} />}
  </AdaptiveModal>;
}
