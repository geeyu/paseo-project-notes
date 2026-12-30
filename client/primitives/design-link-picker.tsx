import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon, useToast } from "@getpaseo/plugin/client/ui";
import type { QueryClient } from "@tanstack/react-query";
import { useQuery } from "@tanstack/react-query";
import type React from "react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import { sanitizeDesignLabel, sanitizeDisplayTitle } from "../../shared/display-labels";
import { designLibraryListRpc, designLibraryUpdateMetaRpc } from "../../shared/report-rpc";
import type { DesignLibraryEntryView } from "../../shared/report-schema";
import { t } from "../../shared/text";
import type { CallRpc } from "../canvas/types";
import {
  AdaptiveModal,
  Banner,
  Button,
  NO_WRAP_LABEL,
  SearchField,
  VirtualFlatList,
  control,
  errorMessage,
  fontSize,
  hairline,
  hoverable,
  iconSize,
  radius,
  space,
  toneColor,
} from "../kit";
import { invalidateProjectNotesQueries, queryKeys, usePluginQueryClient } from "../queries/keys";
import { createRpcDispatcher } from "./host-bridge";

function existingTaskIdsOf(design: Pick<DesignLibraryEntryView, "taskIds" | "noteId">): string[] {
  const out = new Set<string>();
  for (const id of design.taskIds ?? []) {
    if (typeof id === "string" && id.trim()) out.add(id.trim());
  }
  if (typeof design.noteId === "string" && design.noteId.trim()) {
    out.add(design.noteId.trim());
  }
  return [...out];
}

function designRefKey(design: Pick<DesignLibraryEntryView, "key" | "slug">): string {
  return `${design.key}/${design.slug}`;
}

/**
 * Unlinks `taskId` from one design while strictly preserving all other tasks linked to that design.
 */
export async function unlinkDesignFromTask(opts: {
  callRpc: CallRpc;
  queryClient: QueryClient;
  hostId: string;
  taskId: string;
  design: { key: string; slug: string; taskIds?: readonly string[]; noteId?: string | null };
}): Promise<void> {
  const { callRpc, queryClient, hostId, taskId, design } = opts;
  let currentIds: string[];
  let currentNoteId: string | null | undefined = design.noteId;
  if (design.taskIds !== undefined) {
    currentIds = existingTaskIdsOf({ taskIds: [...design.taskIds], noteId: design.noteId ?? undefined });
  } else {
    const listed = await callRpc(designLibraryListRpc, { filter: "designs", includeComments: false });
    const found = (listed.designs ?? []).find(entry => entry.key === design.key && entry.slug === design.slug);
    if (!found) {
      throw new Error(t("reportExport.errorDesignNotFound", { design: `${design.key}/${design.slug}` }));
    }
    currentIds = existingTaskIdsOf(found);
    currentNoteId = found.noteId ?? design.noteId;
  }
  const nextTaskIds = currentIds.filter(id => id !== taskId);
  await callRpc(designLibraryUpdateMetaRpc, {
    key: design.key,
    slug: design.slug,
    taskIds: nextTaskIds,
    ...(currentNoteId === taskId ? { noteId: nextTaskIds[0] ?? null } : {}),
  });
  await invalidateProjectNotesQueries(queryClient, hostId, {
    itemId: taskId,
    includeDesigns: true,
    includeTaskContext: true,
    includeSpaceInbox: true,
    includeDashboard: false,
  });
}

export interface DesignLinkPickerModalProps {
  theme: PluginTheme;
  hostId: string;
  taskId: string;
  open: boolean;
  compact?: boolean;
  /** Optional known linked design keys (`key/slug`) as fallback before list metadata arrives. */
  initialLinkedRefs?: readonly string[];
  /** Explicit RPC dispatcher for surfaces outside `PluginRpcProvider` (e.g. ChatFooter TaskDialog). */
  callRpc?: CallRpc;
  onClose: () => void;
  onSaved?: (linkedCount: number) => void;
}

const entryKeyExtractor = (entry: DesignLibraryEntryView) => designRefKey(entry);

/**
 * Reusable M:N design-linking modal shared between Board (`NoteDetail`) and conversation (`TaskDialog`).
 * Loads all active (non-archived) designs, supports search + multi-select, and updates each changed
 * design's `taskIds[]` via `designLibraryUpdateMetaRpc` without ever discarding other linked tasks.
 */
export function DesignLinkPickerModal(props: DesignLinkPickerModalProps): React.ReactElement | null {
  if (!props.open) return null;
  if (props.callRpc) return <DesignLinkPickerContent {...props} callRpc={props.callRpc} />;
  return <DesignLinkPickerWithHostRpc {...props} />;
}

function DesignLinkPickerWithHostRpc(props: DesignLinkPickerModalProps): React.ReactElement {
  const listDesigns = useRpc(designLibraryListRpc);
  const updateMeta = useRpc(designLibraryUpdateMetaRpc);
  const callRpc = useMemo<CallRpc>(
    () => createRpcDispatcher<CallRpc>([
      [designLibraryListRpc, listDesigns],
      [designLibraryUpdateMetaRpc, updateMeta],
    ]),
    [listDesigns, updateMeta],
  );
  return <DesignLinkPickerContent {...props} callRpc={callRpc} />;
}

function DesignLinkPickerContent({
  theme,
  hostId,
  taskId,
  open,
  compact = false,
  initialLinkedRefs,
  callRpc,
  onClose,
  onSaved,
}: DesignLinkPickerModalProps & { callRpc: CallRpc }): React.ReactElement {
  const { colors } = theme;
  const toast = useToast();
  const queryClient = usePluginQueryClient();

  const [search, setSearch] = useState("");
  const [selectedRefs, setSelectedRefs] = useState<Set<string>>(() => new Set(initialLinkedRefs ?? []));
  const [initialized, setInitialized] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  const listQuery = useQuery({
    queryKey: queryKeys.designLibrary(hostId, `link-picker:${taskId}`),
    queryFn: () => callRpc(designLibraryListRpc, { filter: "designs", includeComments: false }),
    staleTime: 10_000,
    refetchOnWindowFocus: false,
    retry: false,
  });

  const activeDesigns = useMemo<DesignLibraryEntryView[]>(() => {
    const raw = listQuery.data?.designs ?? [];
    return raw
      .filter(entry => entry.kind !== "report" && entry.key !== "reports" && !entry.archived)
      .sort((a, b) => (b.updatedAt ?? b.createdAt ?? "").localeCompare(a.updatedAt ?? a.createdAt ?? ""));
  }, [listQuery.data?.designs]);

  const activeDesignRefs = useMemo(
    () => new Set(activeDesigns.map(designRefKey)),
    [activeDesigns],
  );

  const initialLinkedSet = useMemo(() => {
    const set = new Set<string>();
    if (!listQuery.isSuccess) {
      for (const ref of initialLinkedRefs ?? []) {
        const clean = ref.trim();
        if (clean) set.add(clean);
      }
      return set;
    }
    for (const ref of initialLinkedRefs ?? []) {
      const clean = ref.trim();
      if (clean && activeDesignRefs.has(clean)) set.add(clean);
    }
    for (const entry of activeDesigns) {
      if (existingTaskIdsOf(entry).includes(taskId)) {
        set.add(designRefKey(entry));
      }
    }
    return set;
  }, [activeDesignRefs, activeDesigns, initialLinkedRefs, listQuery.isSuccess, taskId]);

  useEffect(() => {
    if (!initialized && listQuery.isSuccess) {
      setSelectedRefs(new Set(initialLinkedSet));
      setInitialized(true);
    }
  }, [initialized, listQuery.isSuccess, initialLinkedSet]);

  const filteredDesigns = useMemo(() => {
    const needle = search.trim().toLowerCase();
    if (!needle) return activeDesigns;
    return activeDesigns.filter(entry => {
      const title = sanitizeDesignLabel({ title: entry.title, slug: entry.slug, key: entry.key }, "").toLowerCase();
      const pool = (entry.poolName ?? "").toLowerCase();
      return title.includes(needle) || entry.slug.toLowerCase().includes(needle) || pool.includes(needle);
    });
  }, [activeDesigns, search]);

  const toggleRef = useCallback((ref: string) => {
    if (saving) return;
    setSelectedRefs(prev => {
      const next = new Set(prev);
      if (next.has(ref)) next.delete(ref);
      else next.add(ref);
      return next;
    });
  }, [saving]);

  const handleSave = async () => {
    if (saving) return;
    setSaving(true);
    setSaveError(null);
    const updates: Array<{ entry: DesignLibraryEntryView; nextTaskIds: string[]; nextNoteId?: string | null }> = [];
    let appliedCount = 0;
    try {
      for (const entry of activeDesigns) {
        const ref = designRefKey(entry);
        const currentIds = existingTaskIdsOf(entry);
        const wasLinked = currentIds.includes(taskId);
        const wantLinked = selectedRefs.has(ref);
        if (wasLinked === wantLinked) continue;
        const nextTaskIds = wantLinked
          ? [...currentIds, taskId]
          : currentIds.filter(id => id !== taskId);
        updates.push({
          entry,
          nextTaskIds,
          ...(entry.noteId === taskId && !wantLinked ? { nextNoteId: nextTaskIds[0] ?? null } : {}),
        });
      }

      for (const item of updates) {
        await callRpc(designLibraryUpdateMetaRpc, {
          key: item.entry.key,
          slug: item.entry.slug,
          taskIds: item.nextTaskIds,
          ...(item.nextNoteId !== undefined ? { noteId: item.nextNoteId } : {}),
        });
        appliedCount += 1;
      }

      if (appliedCount > 0) {
        await invalidateProjectNotesQueries(queryClient, hostId, {
          itemId: taskId,
          includeDesigns: true,
          includeTaskContext: true,
          includeSpaceInbox: true,
          includeDashboard: false,
        });
        toast?.show?.(t("vNext.linkDesignSaved"), { variant: "success" });
      }
      onSaved?.(selectedRefs.size);
      onClose();
    } catch (failure) {
      if (appliedCount > 0) {
        await invalidateProjectNotesQueries(queryClient, hostId, {
          itemId: taskId,
          includeDesigns: true,
          includeTaskContext: true,
          includeSpaceInbox: true,
          includeDashboard: false,
        }).catch(() => undefined);
      }
      const refreshed = await listQuery.refetch().catch(() => null);
      if (refreshed?.isSuccess && refreshed.data?.designs) {
        const freshLinked = new Set<string>();
        for (const entry of refreshed.data.designs) {
          if (entry.kind === "report" || entry.key === "reports" || entry.archived) continue;
          if (existingTaskIdsOf(entry).includes(taskId)) {
            freshLinked.add(designRefKey(entry));
          }
        }
        setSelectedRefs(freshLinked);
      } else {
        const synced = new Set<string>();
        for (const entry of activeDesigns) {
          if (existingTaskIdsOf(entry).includes(taskId)) synced.add(designRefKey(entry));
        }
        for (const applied of updates.slice(0, appliedCount)) {
          const ref = designRefKey(applied.entry);
          if (applied.nextTaskIds.includes(taskId)) synced.add(ref);
          else synced.delete(ref);
        }
        setSelectedRefs(synced);
      }
      setSaveError(errorMessage(failure, t("board.operationFailed")));
    } finally {
      setSaving(false);
    }
  };

  const rowHeight = compact ? control.compactLg : 48;
  const accentMark = toneColor(theme, "accent", "mark");
  const listContentContainerStyle = useMemo(() => ({
    paddingHorizontal: space.lg,
    paddingBottom: space.md,
    gap: space.xs + 2,
  }), []);

  const renderDesignRow = useCallback(({ item: entry }: { item: DesignLibraryEntryView }) => {
    const ref = designRefKey(entry);
    const checked = selectedRefs.has(ref);
    const title = sanitizeDesignLabel({ title: entry.title, slug: entry.slug, key: entry.key }, t("boot.designLabel"));
    const poolLabel = sanitizeDisplayTitle(entry.poolName);
    const artboardCount = entry.artboardCount ?? entry.artboardRefs?.length ?? entry.artboards?.length ?? 0;
    const linkedTaskCount = existingTaskIdsOf(entry).length;
    const metaParts = [
      poolLabel,
      artboardCount > 0 ? t("designs.cardArtboards", { count: artboardCount }) : null,
      linkedTaskCount > 0 ? t("vNext.designLinksMultiHint", { count: linkedTaskCount }) : null,
    ].filter((part): part is string => Boolean(part));

    return (
      <Pressable
        testID={`design-link-option-${ref}`}
        accessibilityRole="checkbox"
        accessibilityLabel={title}
        accessibilityState={{ checked, disabled: saving }}
        disabled={saving}
        onPress={() => toggleRef(ref)}
        hitSlop={compact ? { top: 2, bottom: 2 } : undefined}
        style={state => {
          const { pressed, hovered } = hoverable(state);
          return {
            flexDirection: "row",
            alignItems: "center",
            gap: space.sm,
            minHeight: rowHeight,
            paddingHorizontal: space.md,
            paddingVertical: space.xs + 3,
            borderRadius: radius.md,
            borderWidth: hairline,
            borderColor: checked ? toneColor(theme, "accent", "line") : colors.border,
            backgroundColor: checked
              ? toneColor(theme, "accent", "soft")
              : pressed || hovered
                ? colors.surface2
                : colors.surface1,
            opacity: saving ? 0.6 : 1,
          };
        }}
      >
        <View
          style={{
            width: 18,
            height: 18,
            borderRadius: radius.sm,
            borderWidth: 1.5,
            borderColor: checked ? accentMark : colors.border,
            backgroundColor: checked ? accentMark : "transparent",
            alignItems: "center",
            justifyContent: "center",
            flexShrink: 0,
          }}
        >
          {checked ? <Icon name="Check" size={12} color={colors.surface0} /> : null}
        </View>
        <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
          <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: fontSize.small, fontWeight: checked ? "600" : "500" }}>
            {title}
          </Text>
          {metaParts.length > 0 ? (
            <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>
              {metaParts.join(t("ui.metaSeparator"))}
            </Text>
          ) : null}
        </View>
        <Icon name="Palette" size={iconSize.md} color={checked ? accentMark : colors.foregroundMuted} />
      </Pressable>
    );
  }, [accentMark, colors.border, colors.foreground, colors.foregroundMuted, colors.surface0, colors.surface1, colors.surface2, compact, rowHeight, saving, selectedRefs, theme, toggleRef]);

  return (
    <AdaptiveModal
      theme={theme}
      open={open}
      title={t("vNext.linkDesignTitle")}
      scrollable={false}
      layer="POPOVER"
      dismissible={!saving}
      contentContainerStyle={{ padding: 0, gap: 0 }}
      onOpenChange={next => {
        if (!next && !saving) onClose();
      }}
    >
      <View testID="design-link-picker-modal" style={{ flex: 1, minHeight: 0 }}>
        <View style={{ flexShrink: 0, padding: space.lg, paddingBottom: space.sm, gap: space.sm }}>
          <SearchField
            theme={theme}
            value={search}
            onChangeText={next => { if (!saving) setSearch(next); }}
            placeholder={t("vNext.linkDesignSearch")}
            accessibilityLabel={t("vNext.linkDesignSearch")}
            grow={false}
          />
          {saveError ? (
            <Banner theme={theme} tone="danger" message={saveError} onDismiss={() => setSaveError(null)} />
          ) : null}
        </View>

        {listQuery.isPending ? (
          <View style={{ alignItems: "center", justifyContent: "center", paddingVertical: space.xl }}>
            <ActivityIndicator color={colors.foregroundMuted} />
          </View>
        ) : listQuery.isError ? (
          <View style={{ paddingHorizontal: space.lg, paddingVertical: space.md }}>
            <Banner
              theme={theme}
              tone="danger"
              message={errorMessage(listQuery.error, t("board.operationFailed"))}
              action={{ label: t("detail.retry"), onPress: () => { void listQuery.refetch(); } }}
            />
          </View>
        ) : activeDesigns.length === 0 ? (
          <View style={{ alignItems: "center", paddingHorizontal: space.lg, paddingVertical: space.xl, gap: space.xs }}>
            <Icon name="Palette" size={iconSize.lg} color={colors.foregroundMuted} />
            <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small, textAlign: "center" }}>
              {t("vNext.linkDesignEmpty")}
            </Text>
          </View>
        ) : filteredDesigns.length === 0 ? (
          <View testID="design-link-picker-no-match" style={{ alignItems: "center", paddingHorizontal: space.lg, paddingVertical: space.xl, gap: space.sm }}>
            <Icon name="Search" size={iconSize.lg} color={colors.foregroundMuted} />
            <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small, textAlign: "center" }}>
              {t("vNext.linkDesignNoMatch")}
            </Text>
            <Button
              testID="design-link-picker-clear-search"
              theme={theme}
              size="sm"
              compact={compact}
              variant="secondary"
              icon="X"
              label={t("vNext.clearSearch")}
              disabled={saving}
              onPress={() => setSearch("")}
            />
          </View>
        ) : (
          <VirtualFlatList
            data={filteredDesigns}
            keyExtractor={entryKeyExtractor}
            initialNumToRender={16}
            maxToRenderPerBatch={16}
            windowSize={5}
            keyboardShouldPersistTaps="handled"
            style={{ flex: 1, minHeight: 0 }}
            contentContainerStyle={listContentContainerStyle}
            renderItem={renderDesignRow}
          />
        )}

        <View
          style={{
            flexShrink: 0,
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "flex-end",
            gap: space.sm,
            paddingHorizontal: space.lg,
            paddingVertical: space.md,
            borderTopWidth: hairline,
            borderTopColor: colors.border,
            backgroundColor: colors.surface0,
          }}
        >
          <Text style={{ ...NO_WRAP_LABEL, marginRight: "auto" as never, color: colors.foregroundMuted, fontSize: fontSize.meta, fontVariant: ["tabular-nums"] }}>
            {t("detail.designsTitle", { count: selectedRefs.size })}
          </Text>
          <Button
            theme={theme}
            size="sm"
            compact={compact}
            label={t("board.cancel")}
            disabled={saving}
            onPress={onClose}
          />
          <Button
            testID="design-link-picker-save"
            theme={theme}
            size="sm"
            compact={compact}
            variant="primary"
            icon="Check"
            label={t("editor.save")}
            busy={saving}
            disabled={saving || listQuery.isPending}
            onPress={() => { void handleSave(); }}
          />
        </View>
      </View>
    </AdaptiveModal>
  );
}
