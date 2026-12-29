import { t } from "../shared/text";
import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon, Modal } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useCallback, useMemo, useState, useSyncExternalStore } from "react";
import { Platform, Pressable, Text, View } from "react-native";
import { INBOX_PROJECT_ID, type BoardItem, type BoardSnapshot } from "../shared/board";
import { templateVariables } from "../shared/composer";
import { promptsReadRpc, type PromptItem } from "../shared/prompts";
import { QUICK_LIMIT, QUICK_PILL_LIMIT, pillLabel, quickEntries, quickRef, quickSettingsRpc, type QuickEntry } from "../shared/quick";
import type { QuickStore } from "./quick-store";
import { Badge, Banner, Button, EmptyState, IconButton, NO_WRAP_LABEL, cardElevation, control, fontSize, hairline, hoverable, iconSize, radius, space, toneColor } from "./kit";

/** Whether a prompt needs its {{variables}} filled before it can go out (the picker's own test). */
export const isTemplate = (item: Pick<BoardItem | PromptItem, "title" | "body">) => templateVariables(item.body || item.title).length > 0;

/** A note's place in the list, as `quickRef` names an entry. */
const noteRef = (item: Pick<BoardItem, "projectId" | "id">) => `${item.projectId}:${item.id}`;

/** A decoupled PromptStore item as a quick prompt entry (retaining its UUID so quickNoteRpc stays compatible). */
export function promptEntryFor(prompt: PromptItem, projectId = INBOX_PROJECT_ID): QuickEntry {
  return {
    projectId,
    itemId: prompt.id,
    label: prompt.title,
    template: isTemplate(prompt),
    hidden: prompt.deletedAt !== null,
    revision: prompt.revision,
  };
}

/** A note as a quick prompt entry, from the board's copy of it. */
export function entryFor(item: BoardItem): QuickEntry {
  return { projectId: item.projectId, itemId: item.id, label: item.title, template: isTemplate(item), hidden: item.deletedAt !== null || item.kind !== "prompt", revision: item.revision };
}

/**
 * Syncs quick prompt entries against the decoupled `PromptStore` (matching by preserved prompt UUID),
 * keeping titles, {{variables}} status and soft-delete visibility in lockstep without scanning boards.
 */
export function quickCorrectionsFromPrompts(entries: readonly QuickEntry[], prompts: readonly PromptItem[]): QuickEntry[] | null {
  const byId = new Map<string, PromptItem>();
  for (const prompt of prompts) byId.set(prompt.id, prompt);
  let changed = false;
  const next = entries.map(entry => {
    const prompt = byId.get(entry.itemId);
    if (!prompt || prompt.revision <= entry.revision) return entry;
    const fresh = promptEntryFor(prompt, entry.projectId);
    if (fresh.label === entry.label && fresh.template === entry.template && fresh.hidden === entry.hidden) return entry;
    changed = true;
    return fresh;
  });
  return changed ? next : null;
}

/**
 * Entries brought in line with the board: title, {{variables}}, trash or kind. Only from a copy of the note newer than
 * the entry, so an app whose board is a few seconds old never undoes what another app just saved. A note missing from
 * a board is left alone (that copy may predate it); deleting it for good removes its entry where that happens.
 */
export function quickCorrections(entries: readonly QuickEntry[], boards: readonly BoardSnapshot[]): QuickEntry[] | null {
  const items = new Map<string, BoardItem>();
  for (const board of boards) for (const item of board.items) items.set(noteRef(item), item);
  let changed = false;
  const next = entries.map(entry => {
    const item = items.get(quickRef(entry));
    if (!item || item.revision <= entry.revision) return entry;
    const fresh = entryFor(item);
    if (fresh.label === entry.label && fresh.template === entry.template && fresh.hidden === entry.hidden) return entry;
    changed = true;
    return fresh;
  });
  return changed ? next : null;
}

/** The live list (hidden entries included), re-rendering when any app changes it. */
export function useQuickList(store: QuickStore | undefined): QuickEntry[] {
  const subscribe = useCallback((listener: () => void) => store ? store.subscribe(listener) : () => undefined, [store]);
  useSyncExternalStore(subscribe, () => store?.version() ?? -1, () => store?.version() ?? -1);
  return store?.entries() ?? [];
}

/**
 * Saves a change against the revision the list was read at. When another app saved first, the change is applied to
 * that newer list instead (three tries). `change` returns null when there is nothing to do.
 */
export function useQuickSave(store: QuickStore | undefined) {
  const read = useRpc(quickSettingsRpc.read), write = useRpc(quickSettingsRpc.write);
  return useCallback(async (change: (entries: QuickEntry[]) => QuickEntry[] | null): Promise<boolean> => {
    if (!store) return false;
    let entries = store.entries(), revision = store.revision();
    for (let attempt = 0; attempt < 3; attempt++) {
      if (revision === null || attempt > 0) {
        const current = await read({});
        revision = current.revision; entries = current.status === "ready" ? quickEntries(current.values) : [];
      }
      const next = change(entries);
      if (!next) return false;
      const result = await write({ revision, values: { prompts: next } });
      if (result.status === "saved") { store.adopt(result.values, result.revision); return true; }
      if (result.status === "invalid") throw new Error(t("quick.invalid", { error: result.error.slice(0, 300) }));
    }
    throw new Error(t("quick.conflict"));
  }, [store, read, write]);
}

/** The changes a user makes to the list: add or remove a prompt, move one, drop one. */
export const quickChanges = {
  toggle: (item: BoardItem, on: boolean) => (entries: QuickEntry[]) => {
    const ref = noteRef(item), present = entries.some(entry => quickRef(entry) === ref || entry.itemId === item.id);
    if (on) return present ? entries.filter(entry => quickRef(entry) !== ref && entry.itemId !== item.id) : null;
    if (present) return null;
    if (entries.length >= QUICK_LIMIT) throw new Error(t("quick.full", { count: QUICK_LIMIT }));
    return [...entries, entryFor(item)];
  },
  togglePrompt: (prompt: PromptItem, on: boolean) => (entries: QuickEntry[]) => {
    const present = entries.some(entry => entry.itemId === prompt.id);
    if (on) return present ? entries.filter(entry => entry.itemId !== prompt.id) : null;
    if (present) return null;
    if (entries.length >= QUICK_LIMIT) throw new Error(t("quick.full", { count: QUICK_LIMIT }));
    return [...entries, promptEntryFor(prompt)];
  },
  move: (ref: string, delta: number) => (entries: QuickEntry[]) => {
    const index = entries.findIndex(entry => quickRef(entry) === ref), target = index + delta;
    if (index < 0 || target < 0 || target >= entries.length) return null;
    const next = [...entries], [moved] = next.splice(index, 1);
    next.splice(target, 0, moved!);
    return next;
  },
  remove: (refs: readonly string[]) => (entries: QuickEntry[]) => {
    const next = entries.filter(entry => !refs.includes(quickRef(entry)) && !refs.includes(entry.itemId));
    return next.length === entries.length ? null : next;
  },
};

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

/**
 * Above the prompt list: what goes above every agent's composer, as the composer shows it. Pressing it opens the
 * manager. With nothing chosen it says how to choose.
 */
export function QuickStrip({ theme, entries, compact, onManage }: { theme: PluginTheme; entries: readonly QuickEntry[]; compact: boolean; onManage: () => void }) {
  const shown = entries.filter(entry => !entry.hidden), accent = toneColor(theme, "accent", "mark"), accentText = toneColor(theme, "accent", "text");
  return <View style={{ paddingHorizontal: space.md, paddingTop: space.sm }}>
    <Pressable testID="quick-strip" accessibilityRole="button" accessibilityLabel={t("quick.stripLabel", { count: shown.length })} onPress={onManage}
      style={state => {
        const { pressed, hovered } = hoverable(state);
        return [{ flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: compact ? control.compactLg : 40, paddingHorizontal: space.md, paddingVertical: space.xs + 2, borderRadius: radius.lg, borderWidth: hairline,
          borderColor: hovered ? theme.colors.foregroundMuted : theme.colors.border, backgroundColor: pressed || hovered ? theme.colors.surface2 : theme.colors.surface1, opacity: pressed ? 0.85 : 1 }, cardElevation(theme, Boolean(hovered))];
      }}>
      <View style={{ flexShrink: 0 }}><Icon name="Zap" size={iconSize.lg} color={accent} /></View>
      <Text numberOfLines={Platform?.OS === "web" ? undefined : 1} style={{ ...NO_WRAP_LABEL, color: theme.colors.foreground, fontSize: fontSize.small, fontWeight: "600" }}>{t("quick.stripTitle")}</Text>
      {shown.length ? <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs + 2, flexGrow: 1, flexShrink: 1, minWidth: 0, overflow: "hidden" }}>
        {compact ? <Text numberOfLines={1} style={{ flexShrink: 1, color: theme.colors.foregroundMuted, fontSize: fontSize.meta }}>{t("quick.stripCount", { count: shown.length })}</Text> : <PillRow theme={theme} shown={shown} />}
      </View> : <Text numberOfLines={compact ? 2 : 1} style={{ flexGrow: 1, flexShrink: 1, minWidth: 0, color: theme.colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 17 }}>{t("quick.stripEmpty")}</Text>}
      <Text style={{ ...NO_WRAP_LABEL, color: accentText, fontSize: fontSize.small, fontWeight: "500" }}>{t("quick.manage")}</Text>
      <View style={{ flexShrink: 0 }}><Icon name="ChevronRight" size={iconSize.md} color={accent} /></View>
    </Pressable>
  </View>;
}

/** Why an entry shows no pill (or opens a form), resolved against the PromptStore first then legacy board copy. */
function entryNotes(entry: QuickEntry, resolved: PromptItem | BoardItem | null | undefined): { label: string; tone: "accent" | "neutral" | "danger" }[] {
  const notes: { label: string; tone: "accent" | "neutral" | "danger" }[] = [];
  if (resolved === null) notes.push({ label: t("quick.missing"), tone: "danger" });
  else if (entry.hidden || (resolved && resolved.deletedAt !== null)) notes.push({ label: t("quick.hidden"), tone: "neutral" });
  if (entry.template) notes.push({ label: t("quick.template"), tone: "accent" });
  return notes;
}

/**
 * The list in pill order: move up or down, take off. Reads the decoupled `PromptStore` via `promptsReadRpc`
 * first (matching migrated entries by preserved UUID) and falls back to `find` for board-sourced callers.
 */
export function QuickManager({ theme, hostId = "default", compact = false, open, onClose, entries, find, prompts: providedPrompts, busy, error, onMove, onRemove, onEdit, onEditPrompt }: {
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
}) {
  const { colors } = theme, shown = entries.filter(entry => !entry.hidden);
  const resolvedHostId = hostId || "default";
  const [notice, setNotice] = useState<string | null>(null);
  const readPrompts = useRpc(promptsReadRpc);
  const promptStoreQuery = useQuery({
    queryKey: ["project-notes", "quick-manager", "prompts", resolvedHostId],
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

  return <Modal title={t("quick.managerTitle")} open={open} onOpenChange={value => { if (!value) onClose(); }}>
    <Modal.Content contentContainerStyle={{ padding: space.xl, gap: space.lg }}>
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
            {(onEditPrompt || onEdit) ? <Button theme={theme} label={t("quick.edit")} icon="Pencil" size="sm" compact={compact} variant="primary" disabled={busy || isHidden} onPress={edit} /> : null}
            <Button theme={theme} label={t("quick.delete")} accessibilityLabel={t("quick.deleteTitle", { title })} icon="Trash2" size="sm" compact={compact} tone="danger" disabled={busy} onPress={() => onRemove(entry)} />
          </View>
        </View>;
      })}</View> : <EmptyState theme={theme} icon="Zap" tone="accent" title={t("quick.emptyTitle")} message={t("quick.emptyMessage")} />}
    </Modal.Content>
  </Modal>;
}
