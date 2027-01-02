import { currentLanguage } from "../shared/i18n";
import { t } from "../shared/text";
import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { ActivityIndicator, Pressable, Text, View, useWindowDimensions } from "react-native";
import { normalizeCoreDesignState, type DesignArchetype } from "../shared/canvas/design";
import { inferDesignIntent, type DesignIntentFocus } from "../shared/canvas/intent";
import { UI_TOKEN_THEME_META, type UiTokenTheme } from "../shared/canvas/themes";
import type { DesignLibraryCreateBlankOutput, DesignLibraryEntryView } from "../shared/report";
import { designLibraryCleanRpc, designLibraryCreateBlankRpc, designLibraryStartDesignRpc, designLibraryUpdateMetaRpc, designTemplateListRpc } from "../shared/report-rpc";
import { launchOptionsRpc } from "../shared/launch";
import { INBOX_PROJECT_ID, type BoardItem } from "../shared/board";
import { sanitizeDesignLabel, sanitizeDisplayTitle } from "../shared/display-labels";
import type { Pool } from "../shared/taxonomy";
import { AdaptiveModal, Banner, Button, EmptyState, NO_WRAP_LABEL, ProjectMark, SearchField, TextField, aria, control, errorMessage, fontSize, hairline, hoverable, iconSize, isDarkTheme, radius, space, toneColor, withAlpha } from "./kit";
import { agentDisplayName, agentMetaLine } from "./agent-picker";
import { DesignCanvasView } from "./design-canvas-view";
import { formatDesignVersionStats } from "./design-gallery";
import { OverlayModalShell } from "./design-modal-shell";
import { isIos, isWeb } from "./platform/capabilities";
import { keyboardAvoidingComponent, useInsideNativeOverlayBoundary, type ZIndexLayer } from "./platform/overlay-portal";
import { invalidateProjectNotesQueries, queryKeys } from "./queries/keys";
import type { DesignFocusRequest } from "./board-controller";

function designDisplayTitle(design: Pick<DesignLibraryEntryView, "title" | "slug" | "key">): string {
  return sanitizeDesignLabel(
    { title: design.title, slug: design.slug, key: design.key },
    t("designs.cardUntitled"),
  );
}

/** Shared rename persistence helper reused by DesignCanvasOverlayHost and DesignPopover. */
export async function saveDesignRename(input: {
  design: Pick<DesignLibraryEntryView, "key" | "slug">;
  title: string;
  hostId: string;
  updateMeta: (req: { key: string; slug: string; title: string }) => Promise<unknown>;
  queryClient: ReturnType<typeof useQueryClient>;
  toast: ReturnType<typeof useToast>;
}): Promise<{ ok: true } | { ok: false; error: string }> {
  const next = input.title.trim();
  if (!next) return { ok: false, error: t("designLibrary.nameRequired") };
  try {
    await input.updateMeta({ key: input.design.key, slug: input.design.slug, title: next });
    const resolvedHostId = input.hostId || "default";
    await invalidateProjectNotesQueries(input.queryClient, resolvedHostId, { includeDesigns: true });
    input.toast.show(t("designLibrary.renamed"), { variant: "success" });
    return { ok: true };
  } catch (failure) {
    return { ok: false, error: errorMessage(failure, t("designLibrary.renameFailed")) };
  }
}

export function DesignRenameModal({ theme, target, error, busy, onClose, onTitleChange, onSave }: {
  theme: PluginTheme;
  target: { design: DesignLibraryEntryView; title: string } | null;
  error: string | null; busy: boolean;
  onClose(): void; onTitleChange(title: string): void; onSave(): void;
}) {
  if (!target) return null;
  return (
    <AdaptiveModal
      theme={theme}
      title={t("designLibrary.renameDesign")}
      open
      onOpenChange={value => { if (!value && !busy) onClose(); }}
      layer="CONFIRM"
      dismissible={!busy}
      contentContainerStyle={{ padding: space.lg, gap: space.md }}
    >
      {error ? <Banner theme={theme} tone="danger" message={error} /> : null}
      <TextField theme={theme} label={t("designLibrary.renameDesign")} value={target.title} onChangeText={onTitleChange} placeholder={t("designLibrary.renameDesign")} />
      <View style={{ flexDirection: "row", gap: space.sm }}>
        <Button theme={theme} label={t("designLibrary.cancel")} grow disabled={busy} onPress={onClose} />
        <Button theme={theme} label={t("designLibrary.save")} grow variant="primary" busy={busy} disabled={busy} onPress={onSave} />
      </View>
    </AdaptiveModal>
  );
}

type DesignCardMenuProps = {
  theme: PluginTheme;
  hostId?: string;
  design: DesignLibraryEntryView | null;
  initialStep?: "menu" | "status";
  pools: readonly Pool[];
  tasks: readonly BoardItem[];
  poolNameOf(design: DesignLibraryEntryView): string;
  onClose(): void;
  onOpenCanvas(design: DesignLibraryEntryView): void;
  onExport(design: DesignLibraryEntryView): void;
  onArchived?(design: DesignLibraryEntryView): void;
};

/** One modal for a card's ⋯ menu and its forms; nested native modals are never stacked. */
export function DesignCardMenu(props: DesignCardMenuProps) {
  if (!props.design) return null;
  return <DesignCardMenuContent {...props} design={props.design} />;
}

function DesignCardMenuContent({ theme, hostId = "default", design, initialStep = "menu", pools, tasks, poolNameOf, onClose, onOpenCanvas, onExport, onArchived }: Omit<DesignCardMenuProps, "design"> & { design: DesignLibraryEntryView }) {
  const { colors } = theme;
  const resolvedHostId = hostId || "default";
  const { width } = useWindowDimensions();
  const compact = width > 0 && width < 560;
  const toast = useToast();
  const queryClient = useQueryClient();
  const updateMeta = useRpc(designLibraryUpdateMetaRpc);
  const cleanDesign = useRpc(designLibraryCleanRpc);
  const initialTaskIds = useMemo(() => {
    const raw = design.taskIds?.length ? design.taskIds : design.noteId ? [design.noteId] : [];
    return [...new Set(raw.filter(Boolean))];
  }, [design.noteId, design.taskIds]);
  const [step, setStep] = useState<"menu" | "status" | "rename" | "project" | "task" | "delete">(initialStep);
  const [title, setTitle] = useState(() => designDisplayTitle(design));
  const [taskSearch, setTaskSearch] = useState("");
  const [selectedTaskIds, setSelectedTaskIds] = useState<string[]>(initialTaskIds);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [blockingDecisionsError, setBlockingDecisionsError] = useState(false);
  const [pendingDowngrade, setPendingDowngrade] = useState<{ patch: { lifecycleState: "drafting" | "in_review" } } | null>(null);
  const designId = `${design.key}/${design.slug}`;
  useEffect(() => {
    setStep(initialStep); setTitle(designDisplayTitle(design)); setTaskSearch(""); setSelectedTaskIds(initialTaskIds); setBusy(false); setError(null); setBlockingDecisionsError(false); setPendingDowngrade(null);
  }, [designId, initialStep, initialTaskIds]);

  const sortTasks = useMemo(() => [...tasks].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)), [tasks]);
  const filteredTasks = useMemo(() => {
    const needle = taskSearch.trim().toLowerCase();
    if (!needle) return sortTasks;
    return sortTasks.filter(task => task.title.toLowerCase().includes(needle));
  }, [sortTasks, taskSearch]);
  const invalidate = () => invalidateProjectNotesQueries(queryClient, resolvedHostId, { includeDesigns: true });
  const runMeta = async (
    patch: { title?: string; poolId?: string | null; noteId?: string | null; taskIds?: string[]; lifecycleState?: "drafting" | "in_review" | "approved"; archived?: boolean | null },
    toastKey: "designLibrary.renamed" | "designGallery.metaUpdated" | "designGallery.statusUpdated",
  ) => {
    if (busy) return;
    setBusy(true); setError(null); setBlockingDecisionsError(false);
    try {
      await updateMeta({ key: design.key, slug: design.slug, ...patch });
      await invalidate();
      toast.show(t(toastKey), { variant: "success" });
      if (patch.archived === true) onArchived?.(design);
      onClose();
    } catch (failure) {
      const msg = errorMessage(failure, t("designGallery.metaFailed"));
      if (/BLOCKING_DECISIONS_OPEN/i.test(msg) || /BLOCKING_DECISIONS_OPEN/i.test(String(failure))) {
        setBlockingDecisionsError(true);
      } else {
        setError(msg);
      }
    } finally { setBusy(false); }
  };
  const removeDesign = async () => {
    if (busy) return;
    setBusy(true); setError(null);
    try {
      await cleanDesign({ key: design.key, slug: design.slug, confirm: true });
      await invalidate();
      toast.show(t("designGallery.deletedToast"), { variant: "success" });
      onClose();
    } catch (failure) {
      setError(errorMessage(failure, t("designGallery.deleteFailed")));
    } finally { setBusy(false); }
  };
  const saveRename = () => {
    if (design.archived) return;
    const next = title.trim();
    if (!next) { setError(t("designLibrary.nameRequired")); return; }
    void runMeta({ title: next }, "designLibrary.renamed");
  };
  const row = (key: string, label: string, icon: string, onPress: () => void, options: { trailing?: string; tone?: "danger" } = {}) => {
    const color = options.tone === "danger" ? toneColor(theme, "danger") : colors.foreground;
    return <Pressable key={key} accessibilityRole="button" accessibilityLabel={label} onPress={onPress}
      style={state => {
        const { pressed, hovered } = hoverable(state);
        return {
          flexDirection: "row", alignItems: "center", gap: space.md, minHeight: 42, paddingHorizontal: space.md, borderRadius: radius.md,
          backgroundColor: pressed ? colors.surface2 : hovered ? colors.surface1 : "transparent",
        };
      }}>
      <Icon name={icon} size={16} color={options.tone === "danger" ? toneColor(theme, "danger", "mark") : colors.foregroundMuted} />
      <Text style={{ flex: 1, minWidth: 0, color, fontSize: fontSize.body }}>{label}</Text>
      {options.trailing ? <Text numberOfLines={1} style={{ maxWidth: "42%", color: colors.foregroundMuted, fontSize: fontSize.meta }}>{options.trailing}</Text> : null}
    </Pressable>;
  };
  const option = (key: string, label: string, selected: boolean, onPress: () => void, secondary?: string, leading?: ReactNode) => <Pressable key={key} accessibilityRole="button" accessibilityLabel={label}
    accessibilityState={{ selected }} disabled={busy} onPress={onPress}
    style={state => {
      const { pressed, hovered } = hoverable(state);
      return {
        flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: 42, paddingHorizontal: space.md, borderRadius: radius.md,
        borderWidth: hairline,
        borderColor: selected ? toneColor(theme, "accent", "line") : hovered ? colors.foregroundMuted : colors.border,
        backgroundColor: selected ? toneColor(theme, "accent", "soft") : pressed || hovered ? colors.surface2 : colors.surface1,
      };
    }}>
    {leading ?? null}
    <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
      <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: fontSize.small, fontWeight: selected ? "600" : "400" }}>{label}</Text>
      {secondary ? <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{secondary}</Text> : null}
    </View>
    {selected ? <Icon name="Check" size={14} color={toneColor(theme, "accent", "mark")} /> : null}
  </Pressable>;
  const resetStatusTransient = () => { setError(null); setBlockingDecisionsError(false); setPendingDowngrade(null); };
  const canBackToMenu = initialStep === "menu" && step !== "menu";
  const backBar = canBackToMenu ? <View style={{ paddingHorizontal: space.sm, paddingBottom: space.xs }}>
    <Pressable accessibilityRole="button" accessibilityLabel={t("designGallery.backToMenu")} disabled={busy}
      onPress={() => { resetStatusTransient(); setStep("menu"); }}
      style={state => {
        const { pressed, hovered } = hoverable(state);
        return {
          alignSelf: "flex-start", flexDirection: "row", alignItems: "center", gap: 4, minHeight: 28,
          paddingHorizontal: space.sm, borderRadius: radius.sm,
          backgroundColor: pressed || hovered ? colors.surface1 : "transparent",
        };
      }}>
      <Icon name="ChevronLeft" size={14} color={colors.foregroundMuted} />
      <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "500" }}>{t("designGallery.backToMenu")}</Text>
    </Pressable>
  </View> : null;
  const currentLifecycle = normalizeCoreDesignState(design.lifecycleState);
  const coreStatusLabel =
    currentLifecycle === "in_review"
      ? t("designLibrary.badgePending")
      : currentLifecycle === "approved"
        ? t("designGallery.statusApproved")
        : t("designLibrary.badgeDrafting");
  const currentStatusLabel = design.archived ? `${coreStatusLabel} · ${t("designGallery.statusArchived")}` : coreStatusLabel;
  const statusOptions: Array<{
    key: "drafting" | "in_review" | "approved";
    label: string;
    desc: string;
    tone: "neutral" | "warning" | "success";
    selected: boolean;
    patch: { lifecycleState: "drafting" | "in_review" | "approved" };
  }> = [
    { key: "drafting", label: t("designLibrary.badgeDrafting"), desc: t("designGallery.statusDraftingDesc"), tone: "neutral", selected: currentLifecycle === "drafting", patch: { lifecycleState: "drafting" } },
    { key: "in_review", label: t("designLibrary.badgePending"), desc: t("designGallery.statusInReviewDesc"), tone: "warning", selected: currentLifecycle === "in_review", patch: { lifecycleState: "in_review" } },
    { key: "approved", label: t("designGallery.statusApproved"), desc: t("designGallery.statusApprovedDesc"), tone: "success", selected: currentLifecycle === "approved", patch: { lifecycleState: "approved" } },
  ];
  const archiveToggleLabel = design.archived ? t("designGallery.unarchiveDesign") : t("designGallery.archiveDesign");
  const displayTitle = designDisplayTitle(design);
  const titleText = step === "status" ? t("designGallery.changeStatus") : step === "rename" ? t("designGallery.renameTitle")
    : step === "project" ? t("designGallery.changeProject") : step === "task" ? t("designGallery.linkTask")
      : step === "delete" ? t("designGallery.deleteTitle") : displayTitle;
  const projectName = sanitizeDisplayTitle(poolNameOf(design)) ?? t("designGallery.unassigned");
  const versionSummary = formatDesignVersionStats(design);
  const currentVersionTag = design.currentVersionId ?? design.primaryVersionId ?? design.activeBaseline ?? "";
  const versionMetaLine = [currentVersionTag, versionSummary].filter(Boolean).join(" · ");
  const taskTitle = initialTaskIds.length > 1
    ? t("vNext.designLinksMultiHint", { count: initialTaskIds.length })
    : sanitizeDisplayTitle(design.noteTitle) ?? (initialTaskIds.length === 1 ? t("designGallery.linkedTask") : "");
  const toggleSelectedTask = (taskId: string) => {
    setSelectedTaskIds(prev => (prev.includes(taskId) ? prev.filter(id => id !== taskId) : [...prev, taskId]));
  };

  return (
    <AdaptiveModal
      theme={theme}
      title={titleText}
      open
      onOpenChange={value => { if (!value && !busy) onClose(); }}
      layer="POPOVER"
      dismissible={!busy}
      contentContainerStyle={{ padding: space.sm, gap: space.xs }}
    >
      {backBar}
      {error ? <View style={{ paddingHorizontal: space.sm, paddingBottom: space.xs }}><Banner theme={theme} tone="danger" message={error} onDismiss={() => setError(null)} /></View> : null}
      {step === "menu" ? <>
        <View style={{ paddingHorizontal: space.md, paddingBottom: space.sm, gap: 4 }}>
          <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>
            {t("designGallery.menuSubtitle", { project: projectName, task: taskTitle || t("designGallery.noTaskHint") })}
          </Text>
          {versionMetaLine ? (
            <View testID="design-menu-version-stats" style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
              <Icon name="GitBranch" size={iconSize.sm} color={colors.foregroundMuted} />
              <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontVariant: ["tabular-nums"] }}>
                {versionMetaLine}
              </Text>
            </View>
          ) : null}
        </View>
        {row("open", t("designGallery.openCanvas"), "Maximize2", () => { onClose(); onOpenCanvas(design); })}
        {row("status", t("designGallery.changeStatus"), "SlidersHorizontal", () => { resetStatusTransient(); setStep("status"); }, { trailing: currentStatusLabel })}
        {!design.archived ? row("rename", t("designGallery.rename"), "Pencil", () => { setError(null); setTitle(displayTitle); setStep("rename"); }) : null}
        {row("project", t("designGallery.changeProject"), "FolderInput", () => { setError(null); setStep("project"); }, { trailing: projectName })}
        {row("task", t("designGallery.linkTask"), "Link", () => { setError(null); setTaskSearch(""); setSelectedTaskIds(initialTaskIds); setStep("task"); }, { trailing: taskTitle || t("designGallery.noTaskHint") })}
        {row("export", t("designGallery.exportShare"), "Share2", () => { onClose(); onExport(design); })}
        <View style={{ height: hairline, backgroundColor: colors.border, marginVertical: space.xs }} />
        {row(
          "archive",
          archiveToggleLabel,
          design.archived ? "ArchiveRestore" : "Archive",
          () => void runMeta({ archived: !design.archived }, "designGallery.statusUpdated"),
          { trailing: design.archived ? t("designGallery.statusArchived") : undefined },
        )}
        {row("delete", t("designGallery.deleteDesign"), "Trash2", () => { setError(null); setStep("delete"); }, { tone: "danger" })}
      </> : null}
      {step === "status" ? <View style={{ paddingHorizontal: space.md, paddingBottom: space.sm, gap: space.xs + 2 }}>
        <View style={{ paddingHorizontal: space.sm + 2, paddingVertical: space.xs + 2, borderRadius: radius.md, backgroundColor: colors.surface1, borderWidth: hairline, borderColor: withAlpha(colors.border, 0.8), flexDirection: "row", alignItems: "center", gap: space.sm }}>
          <Icon name="Info" size={14} color={colors.foregroundMuted} />
          <Text style={{ flex: 1, color: colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 17 }}>
            {t("designGallery.changeStatusHint")}
          </Text>
        </View>
        {blockingDecisionsError ? (
          <View testID="design-status-blocking-decisions" style={{ gap: space.xs + 2 }}>
            <Banner theme={theme} tone="warning" message={t("vNext.blockingDecisionsHint")} />
            <Button
              theme={theme}
              testID="design-status-open-canvas-resolve"
              variant="primary"
              icon="Maximize2"
              label={t("vNext.openCanvasToResolve")}
              onPress={() => { onClose(); onOpenCanvas(design); }}
            />
          </View>
        ) : null}
        {pendingDowngrade ? (
          <View testID="design-status-downgrade-confirm" style={{ gap: space.sm }}>
            <Banner theme={theme} tone="warning" message={t("vNext.confirmDowngradeDelivered")} />
            <View style={{ flexDirection: "row", gap: space.sm }}>
              <Button theme={theme} label={t("designLibrary.cancel")} grow disabled={busy} onPress={() => setPendingDowngrade(null)} />
              <Button
                theme={theme}
                testID="design-status-downgrade-submit"
                label={t("designLibrary.save")}
                tone="warning"
                variant="secondary"
                grow
                busy={busy}
                disabled={busy}
                onPress={() => {
                  const patch = pendingDowngrade.patch;
                  setPendingDowngrade(null);
                  void runMeta(patch, "designGallery.statusUpdated");
                }}
              />
            </View>
          </View>
        ) : null}
        {design.archived ? (
          <View testID="design-status-archived-hint">
            <Banner theme={theme} tone="warning" message={t("designGallery.archivedReadOnlyHint")} />
          </View>
        ) : null}
        {statusOptions.map(item => {
          const dark = isDarkTheme(theme);
          const tinted = item.tone !== "neutral";
          const dotColor = tinted ? toneColor(theme, item.tone, "mark") : colors.foregroundMuted;
          const activeBorder = tinted ? toneColor(theme, item.tone, "line") : colors.foregroundMuted;
          const activeBg = tinted ? toneColor(theme, item.tone, "soft") : colors.surface2;
          const checkColor = tinted ? toneColor(theme, item.tone, "mark") : colors.foreground;
          const statusDisabled = busy || Boolean(design.archived);
          const needsDowngradeConfirm =
            design.lifecycleState === "approved"
            && (item.patch.lifecycleState === "drafting" || item.patch.lifecycleState === "in_review");
          return <Pressable key={item.key} testID={`design-status-option-${item.key}`} accessibilityRole="button" accessibilityLabel={item.label}
            accessibilityState={{ selected: item.selected, disabled: statusDisabled }} disabled={statusDisabled}
            onPress={() => {
              if (statusDisabled) return;
              if (needsDowngradeConfirm && item.patch.lifecycleState) {
                setBlockingDecisionsError(false);
                setPendingDowngrade({ patch: { lifecycleState: item.patch.lifecycleState as "drafting" | "in_review" } });
                return;
              }
              setPendingDowngrade(null);
              void runMeta(item.patch, "designGallery.statusUpdated");
            }}
            style={state => {
              const { pressed, hovered } = hoverable(state);
              return {
                flexDirection: "row", alignItems: "center", gap: space.sm + 2, minHeight: 48, paddingHorizontal: space.md, paddingVertical: space.xs + 2, borderRadius: radius.md,
                borderWidth: hairline,
                opacity: design.archived ? 0.5 : 1,
                borderColor: item.selected ? activeBorder : hovered && !statusDisabled ? withAlpha(colors.foreground, dark ? 0.22 : 0.18) : colors.border,
                backgroundColor: item.selected ? activeBg : !statusDisabled && (pressed || hovered) ? colors.surface2 : colors.surface1,
              };
            }}>
            <View style={{ width: 9, height: 9, borderRadius: 5, backgroundColor: dotColor, opacity: tinted ? 1 : 0.7 }} />
            <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
              <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: fontSize.small, fontWeight: item.selected ? "600" : "500" }}>{item.label}</Text>
              <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{item.desc}</Text>
            </View>
            {item.selected ? <Icon name="Check" size={14} color={checkColor} /> : null}
          </Pressable>;
        })}
        <View style={{ height: hairline, backgroundColor: colors.border, marginVertical: space.xs }} />
        <Pressable
          key="archived-toggle"
          testID="design-status-option-archived"
          accessibilityRole="switch"
          accessibilityLabel={archiveToggleLabel}
          accessibilityState={{ checked: Boolean(design.archived) }}
          disabled={busy}
          onPress={() => {
            setPendingDowngrade(null);
            void runMeta({ archived: !design.archived }, "designGallery.statusUpdated");
          }}
          style={state => {
            const { pressed, hovered } = hoverable(state);
            const dark = isDarkTheme(theme);
            const active = Boolean(design.archived);
            return {
              flexDirection: "row", alignItems: "center", gap: space.sm + 2, minHeight: 48, paddingHorizontal: space.md, paddingVertical: space.xs + 2, borderRadius: radius.md,
              borderWidth: hairline,
              borderColor: active ? colors.foregroundMuted : hovered ? withAlpha(colors.foreground, dark ? 0.22 : 0.18) : colors.border,
              backgroundColor: active ? colors.surface2 : pressed || hovered ? colors.surface2 : colors.surface1,
            };
          }}
        >
          <Icon name={design.archived ? "ArchiveRestore" : "Archive"} size={15} color={design.archived ? colors.foreground : colors.foregroundMuted} />
          <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
            <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: fontSize.small, fontWeight: design.archived ? "600" : "500" }}>{archiveToggleLabel}</Text>
            <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{t("designGallery.statusArchivedDesc")}</Text>
          </View>
          <View
            style={{
              width: 34,
              height: 20,
              borderRadius: radius.full,
              padding: 2,
              justifyContent: "center",
              alignItems: design.archived ? "flex-end" : "flex-start",
              backgroundColor: design.archived ? colors.accent : colors.border,
            }}
          >
            <View style={{ width: 16, height: 16, borderRadius: radius.full, backgroundColor: colors.surface0 }} />
          </View>
        </Pressable>
      </View> : null}
      {step === "rename" ? <View style={{ paddingHorizontal: space.md, paddingBottom: space.sm, gap: space.md }}>
        <TextField theme={theme} label={t("designGallery.renameTitle")} value={title} onChangeText={setTitle} placeholder={t("designGallery.renamePlaceholder")} autoFocus />
        <View style={{ flexDirection: "row", gap: space.sm }}>
          <Button theme={theme} label={t("designLibrary.cancel")} grow disabled={busy} onPress={() => setStep("menu")} />
          <Button theme={theme} label={t("designLibrary.save")} grow variant="primary" busy={busy} disabled={busy || !title.trim()} onPress={saveRename} />
        </View>
      </View> : null}
      {step === "project" ? <View style={{ paddingHorizontal: space.md, paddingBottom: space.sm, gap: space.xs }}>
        {option("pool:none", t("designGallery.unassigned"), design.poolId === null || design.poolId === undefined, () => void runMeta({ poolId: null }, "designGallery.metaUpdated"), undefined, <Icon name="Inbox" size={14} color={colors.foregroundMuted} />)}
        {pools.map(pool => option(`pool:${pool.id}`, pool.name, design.poolId === pool.id, () => void runMeta({ poolId: pool.id }, "designGallery.metaUpdated"), undefined, <ProjectMark theme={theme} name={pool.name} size={16} />))}
      </View> : null}
      {step === "task" ? <View testID="design-card-task-step" style={{ paddingHorizontal: space.md, paddingBottom: space.sm, gap: space.xs }}>
        {sortTasks.length > 5 ? (
          <SearchField theme={theme} value={taskSearch} onChangeText={setTaskSearch} grow={false} />
        ) : null}
        {selectedTaskIds.length > 1 ? (
          <Text style={{ color: toneColor(theme, "accent", "text"), fontSize: fontSize.meta, fontWeight: "600" }}>
            {t("vNext.designLinksMultiHint", { count: selectedTaskIds.length })}
          </Text>
        ) : null}
        <ScrollView
          testID="design-card-task-list"
          nestedScrollEnabled
          keyboardShouldPersistTaps="handled"
          style={{ maxHeight: compact ? 300 : 340 }}
          contentContainerStyle={{ gap: space.xs, paddingBottom: space.xs }}
        >
          {option("task:none", t("designGallery.noTask"), selectedTaskIds.length === 0, () => setSelectedTaskIds([]), undefined, <Icon name={selectedTaskIds.length === 0 ? "CheckSquare" : "Square"} size={14} color={selectedTaskIds.length === 0 ? toneColor(theme, "accent", "mark") : colors.foregroundMuted} />)}
          {filteredTasks.map(task => {
            const picked = selectedTaskIds.includes(task.id);
            return option(
              `task:${task.id}`,
              task.title,
              picked,
              () => toggleSelectedTask(task.id),
              undefined,
              <Icon name={picked ? "CheckSquare" : "Square"} size={14} color={picked ? toneColor(theme, "accent", "mark") : colors.foregroundMuted} />,
            );
          })}
        </ScrollView>
        <View
          testID="design-card-task-footer"
          style={{
            flexDirection: "row",
            gap: space.sm,
            paddingTop: space.sm,
            marginTop: space.xs,
            borderTopWidth: hairline,
            borderTopColor: colors.border,
          }}
        >
          <Button theme={theme} label={t("designLibrary.cancel")} grow disabled={busy} onPress={() => setStep("menu")} />
          <Button
            theme={theme}
            label={t("designLibrary.save")}
            grow
            variant="primary"
            busy={busy}
            disabled={busy}
            onPress={() => void runMeta({
              taskIds: selectedTaskIds,
              noteId: selectedTaskIds[0] ?? null,
              ...(design.poolId !== undefined ? { poolId: design.poolId } : {}),
            }, "designGallery.metaUpdated")}
          />
        </View>
      </View> : null}
      {step === "delete" ? <View style={{ paddingHorizontal: space.md, paddingBottom: space.sm, gap: space.md }}>
        <Banner theme={theme} tone="danger" message={t("designGallery.deleteMessage", { title: displayTitle })} />
        <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 18 }}>{t("designGallery.deleteHint")}</Text>
        <View style={{ flexDirection: "row", gap: space.sm }}>
          <Button theme={theme} label={t("designLibrary.cancel")} grow disabled={busy} onPress={() => setStep("menu")} />
          <Button theme={theme} label={t("designGallery.deleteConfirm")} icon="Trash2" tone="danger" grow busy={busy} disabled={busy} onPress={() => void removeDesign()} />
        </View>
      </View> : null}
    </AdaptiveModal>
  );
}

type NewDesignDialogProps = {
  theme: PluginTheme;
  hostId?: string;
  open: boolean;
  compact?: boolean;
  initialMode?: "manual" | "ai";
  defaultPoolId: string | null;
  defaultNoteId?: string | null;
  initialTitle?: string;
  initialBrief?: string;
  pools: readonly Pool[];
  tasks: readonly BoardItem[];
  openAgent?(agentId: string): void;
  onCreatedDesign?(created: DesignLibraryCreateBlankOutput): void;
  onClose(): void;
};

export function NewDesignDialog(props: NewDesignDialogProps) {
  if (!props.open) return null;
  return <NewDesignDialogContent {...props} />;
}

function NewDesignDialogContent({ theme, hostId = "default", open, compact, initialMode, defaultPoolId, defaultNoteId = null, initialTitle, initialBrief, pools, tasks, openAgent, onCreatedDesign, onClose }: NewDesignDialogProps) {
  const { colors } = theme;
  const resolvedHostId = hostId || "default";
  const { width } = useWindowDimensions();
  const isCompact = compact ?? (width > 0 && width < 560);
  const insideNativeOverlayBoundary = useInsideNativeOverlayBoundary();
  const KAV = isIos() ? keyboardAvoidingComponent() : View;
  const kavProps = KAV !== View
    ? { behavior: !insideNativeOverlayBoundary ? ("padding" as const) : undefined }
    : {};
  const toast = useToast();
  const queryClient = useQueryClient();
  const startDesign = useRpc(designLibraryStartDesignRpc);
  const createBlank = useRpc(designLibraryCreateBlankRpc);
  const listTemplatesRpc = useRpc(designTemplateListRpc);
  const optionsRpc = useRpc(launchOptionsRpc);
  const prefilledManualTitle = useMemo(() => {
    const direct = initialTitle?.trim();
    if (direct) return direct;
    const fromTask = defaultNoteId ? tasks.find(task => task.id === defaultNoteId)?.title?.trim() : "";
    return fromTask || "";
  }, [initialTitle, defaultNoteId, tasks]);
  const [createMode, setCreateMode] = useState<"manual" | "ai">(initialMode ?? "manual");
  const [manualTitle, setManualTitle] = useState(prefilledManualTitle);
  const [manualBoardTitle, setManualBoardTitle] = useState("");
  const [manualArchetype, setManualArchetype] = useState<DesignArchetype>("ui");
  const [manualTemplateId, setManualTemplateId] = useState<string | null>(null);
  const [manualTaskIds, setManualTaskIds] = useState<string[]>(() => (defaultNoteId ? [defaultNoteId] : []));
  const [manualTaskPickerOpen, setManualTaskPickerOpen] = useState(false);
  const [brief, setBrief] = useState(initialBrief ?? "");
  const [archetypeOverride, setArchetypeOverride] = useState<DesignArchetype | "auto">("auto");
  const [focusOverride, setFocusOverride] = useState<DesignIntentFocus | null>(null);
  const [themeOverride, setThemeOverride] = useState<UiTokenTheme | null>(null);
  const [pureDraw, setPureDraw] = useState(false);
  const [pureDrawTouched, setPureDrawTouched] = useState(false);
  const [poolId, setPoolId] = useState<string | null>(defaultPoolId);
  const [noteId, setNoteId] = useState<string | null>(defaultNoteId ?? null);
  const [profileId, setProfileId] = useState<string | null>(null);
  const [agentOpen, setAgentOpen] = useState(false);
  const [taskPickerOpen, setTaskPickerOpen] = useState(false);
  const [taskSearch, setTaskSearch] = useState("");
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!open) return;
    setCreateMode(initialMode ?? "manual");
    setManualTitle(prefilledManualTitle);
    setManualBoardTitle("");
    setManualArchetype("ui");
    setManualTemplateId(null);
    setManualTaskIds(defaultNoteId ? [defaultNoteId] : []);
    setManualTaskPickerOpen(false);
    setBrief(initialBrief ?? ""); setArchetypeOverride("auto"); setFocusOverride(null); setThemeOverride(null); setPureDraw(false); setPureDrawTouched(false); setPoolId(defaultPoolId); setNoteId(defaultNoteId ?? null); setProfileId(null); setAgentOpen(false); setTaskPickerOpen(false); setTaskSearch(""); setAdvancedOpen(false); setBusy(false); setError(null);
  }, [open, initialMode, defaultPoolId, defaultNoteId, initialBrief, prefilledManualTitle]);
  const inferred = useMemo(
    () => inferDesignIntent(brief, {
      ...(archetypeOverride !== "auto" ? { archetype: archetypeOverride } : {}),
      ...(focusOverride ? { focus: focusOverride } : {}),
    }),
    [brief, archetypeOverride, focusOverride],
  );
  const selectedPool = useMemo(
    () => (poolId ? pools.find(pool => pool.id === poolId) ?? null : null),
    [poolId, pools],
  );
  const repoId = useMemo(() => {
    if (selectedPool) return selectedPool.repoIds?.[0] ?? "";
    return pools.find(pool => pool.repoIds?.length)?.repoIds?.[0] ?? "";
  }, [selectedPool, pools]);
  const templatesQuery = useQuery({
    queryKey: queryKeys.designTemplates(resolvedHostId),
    enabled: open && createMode === "manual",
    retry: false,
    staleTime: 60_000,
    refetchOnWindowFocus: false,
    queryFn: () => listTemplatesRpc({}),
  });
  const availableTemplates = templatesQuery.data?.templates ?? [];

  const options = useQuery({
    queryKey: queryKeys.launchOptions(resolvedHostId, currentLanguage(), repoId ? `design-gallery:${repoId}` : "design-gallery"),
    enabled: open && createMode === "ai",
    retry: false,
    staleTime: 5 * 60_000,
    refetchOnWindowFocus: false,
    queryFn: () => optionsRpc(repoId ? { projectId: repoId } : {}),
  });
  const hostHasNoRepos = useMemo(() => {
    if (!options.data) return false;
    const projects = options.data.projects ?? [];
    return projects.filter(project => project.id !== INBOX_PROJECT_ID && project.path.trim().length > 0).length === 0;
  }, [options.data]);
  const selectedPoolHasNoRepos = selectedPool !== null && (selectedPool.repoIds?.length ?? 0) === 0;
  useEffect(() => {
    if (pureDrawTouched) return;
    setPureDraw(
      selectedPoolHasNoRepos
        || (hostHasNoRepos && !selectedPool)
        || (inferred.suggestedRepoMode === "none" && !poolId && !noteId),
    );
  }, [selectedPoolHasNoRepos, hostHasNoRepos, selectedPool, inferred.suggestedRepoMode, poolId, noteId, pureDrawTouched]);
  const focusLabel = (focus: DesignIntentFocus) => {
    switch (focus) {
      case "diagram": return t("designGallery.focusDiagram");
      case "spatial-flow": return t("designGallery.focusSpatialFlow");
      case "single-api": return t("designGallery.focusSingleApi");
      case "single-er": return t("designGallery.focusSingleEr");
      case "full-spec": return t("designGallery.focusFullSpec");
      case "motion-lab": return t("designGallery.focusMotionLab");
      case "app-demo": return t("designGallery.focusAppDemo");
      case "single-ui": return t("designGallery.focusSingleUi");
      case "full-ui": return t("designGallery.focusFullUi");
    }
  };
  const themeLabel = (id: UiTokenTheme) => {
    switch (id) {
      case "minimal-tool": return t("designGallery.themeMinimalTool");
      case "tactile-playful": return t("designGallery.themeTactilePlayful");
      case "obsidian-dark": return t("designGallery.themeObsidianDark");
      case "editorial-paper": return t("designGallery.themeEditorialPaper");
      case "glass-ios": return t("designGallery.themeGlassIos");
      case "high-contrast-pro": return t("designGallery.themeHighContrastPro");
    }
  };
  const agents = options.data?.agents ?? [];
  const sortTasks = useMemo(() => [...tasks].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)), [tasks]);
  const filteredTasks = useMemo(() => {
    const needle = taskSearch.trim().toLowerCase();
    if (!needle) return sortTasks;
    return sortTasks.filter(task => task.title.toLowerCase().includes(needle));
  }, [sortTasks, taskSearch]);
  const selectedTask = noteId ? sortTasks.find(task => task.id === noteId) ?? null : null;
  const selectedAgent = agents.find(agent => agent.id === profileId);
  const manualTasksSummary = useMemo(() => {
    if (manualTaskIds.length === 0) return t("designGallery.noTaskHint");
    if (manualTaskIds.length === 1) {
      return sortTasks.find(task => task.id === manualTaskIds[0])?.title ?? t("designGallery.linkedTask");
    }
    return t("vNext.designLinksMultiHint", { count: manualTaskIds.length });
  }, [manualTaskIds, sortTasks]);
  const toggleManualTask = (taskId: string) => {
    setManualTaskIds(prev => (prev.includes(taskId) ? prev.filter(id => id !== taskId) : [...prev, taskId]));
  };
  const switchCreateMode = (nextMode: "manual" | "ai") => {
    setError(null);
    if (nextMode === createMode) return;
    setTaskPickerOpen(false);
    setManualTaskPickerOpen(false);
    if (nextMode === "ai") {
      setNoteId(manualTaskIds[0] ?? null);
      if (!brief.trim() && manualTitle.trim()) {
        setBrief(manualTitle.trim());
      }
    } else {
      if (noteId) {
        setManualTaskIds(prev => (prev.includes(noteId) ? prev : [noteId, ...prev]));
      }
      const trimmedBrief = brief.trim();
      if (!manualTitle.trim() && trimmedBrief && trimmedBrief.length <= 80 && !trimmedBrief.includes("\n")) {
        setManualTitle(trimmedBrief);
      }
    }
    setCreateMode(nextMode);
  };
  const submitManual = async () => {
    const cleanTitle = manualTitle.trim();
    if (!cleanTitle || busy) return;
    setBusy(true); setError(null);
    try {
      const boardTitle = manualBoardTitle.trim();
      const created = await createBlank({
        title: cleanTitle,
        archetype: manualArchetype,
        ...(manualTemplateId ? { templateId: manualTemplateId } : {}),
        poolId,
        ...(manualTaskIds.length > 0 ? { taskIds: manualTaskIds } : {}),
        ...(boardTitle ? { initialArtboardTitle: boardTitle } : {}),
      });
      await invalidateProjectNotesQueries(queryClient, resolvedHostId, { includeDesigns: true });
      toast.show(t("vNext.manualCreatedToast"), { variant: "success" });
      onClose();
      onCreatedDesign?.(created);
    } catch (failure) {
      setError(errorMessage(failure, t("designGallery.startFailed")));
    } finally { setBusy(false); }
  };
  const submit = async () => {
    if (createMode === "manual") {
      await submitManual();
      return;
    }
    if (!brief.trim() || busy) return;
    setBusy(true); setError(null);
    try {
      const result = await startDesign({
        brief: brief.trim(),
        poolId,
        noteId,
        profileId,
        archetype: inferred.archetype,
        focus: inferred.focus,
        ...(themeOverride ? { theme: themeOverride } : {}),
        ...(pureDraw ? { repoMode: "none" as const } : {}),
      });
      await invalidateProjectNotesQueries(queryClient, resolvedHostId, { includeDesigns: true, includeDashboard: false });
      toast.show(t("designGallery.startedToast"), { variant: "success" });
      onClose();
      if (result.agentId) openAgent?.(result.agentId);
    } catch (failure) {
      setError(errorMessage(failure, t("designGallery.startFailed")));
    } finally { setBusy(false); }
  };
  const accentMark = toneColor(theme, "accent", "mark");
  const accentSoft = toneColor(theme, "accent", "soft");
  const chipHeight = isCompact ? control.compactSm : control.md;
  const rowHeight = isCompact ? control.compactLg : control.lg;
  const chip = (key: string, label: string, selected: boolean, onPress: () => void, markName?: string, leading?: ReactNode) => <Pressable key={key} accessibilityRole="button" accessibilityLabel={label}
    accessibilityState={{ selected }} hitSlop={isCompact ? { top: 6, bottom: 6, left: 4, right: 4 } : { top: 4, bottom: 4 }} onPress={onPress}
    style={state => {
      const { pressed, hovered } = hoverable(state);
      return {
        flexShrink: 0, minHeight: chipHeight, paddingHorizontal: space.md, flexDirection: "row", alignItems: "center", gap: 6, borderRadius: radius.full, borderWidth: hairline,
        borderColor: selected ? toneColor(theme, "accent", "line") : hovered ? colors.foregroundMuted : colors.border,
        backgroundColor: selected ? accentSoft : pressed || hovered ? colors.surface2 : colors.surface1,
      };
    }}>
    {leading ?? (markName ? <ProjectMark theme={theme} name={markName} size={14} /> : null)}
    <Text style={{ ...NO_WRAP_LABEL, color: selected ? colors.foreground : colors.foregroundMuted, fontSize: fontSize.small, fontWeight: selected ? "600" : "400" }}>{label}</Text>
  </Pressable>;
  const projectSection = (
    <View style={{ gap: space.xs }}>
      <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "500" }}>{t("designGallery.projectLabel")}</Text>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs }}>
        {chip("pool:none", t("designGallery.unassigned"), poolId === null, () => setPoolId(null))}
        {pools.map(pool => chip(`pool:${pool.id}`, pool.name, poolId === pool.id, () => setPoolId(pool.id), pool.name))}
      </View>
    </View>
  );
  const advancedSections = <>
    <View style={{ gap: space.xs }}>
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.xs }}>
        <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "500" }}>{t("designGallery.archetypeLabel")}</Text>
        <Text numberOfLines={1} style={{ color: toneColor(theme, "accent", "text"), fontSize: fontSize.meta, fontWeight: "600" }}>
          {t("designGallery.intentDetected", { focus: focusLabel(inferred.focus), count: inferred.maxArtboards })}
        </Text>
      </View>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs }}>
        {chip("arch:auto", t("designGallery.archetypeAuto"), archetypeOverride === "auto" && focusOverride === null, () => {
          setArchetypeOverride("auto");
          setFocusOverride(null);
        })}
        {([
          { id: "diagram" as const, focus: "diagram" as const, label: t("designGallery.archetypeDiagram") },
          { id: "diagram" as const, focus: "spatial-flow" as const, label: t("designGallery.focusSpatialFlow") },
          { id: "spec" as const, focus: "single-api" as const, label: t("designGallery.focusSingleApi") },
          { id: "spec" as const, focus: "full-spec" as const, label: t("designGallery.archetypeSpec") },
          { id: "ui" as const, focus: "app-demo" as const, label: t("designGallery.archetypeUi") },
          { id: "ui" as const, focus: "motion-lab" as const, label: t("designGallery.focusMotionLab") },
        ]).map(opt => chip(
          `arch:${opt.focus}`,
          opt.label,
          (archetypeOverride !== "auto" || focusOverride !== null) && inferred.focus === opt.focus,
          () => {
            setArchetypeOverride(opt.id);
            setFocusOverride(opt.focus);
          },
        ))}
      </View>
    </View>
    {inferred.archetype === "ui" || inferred.focus === "spatial-flow" ? <View style={{ gap: space.xs }}>
      <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "500" }}>{t("designGallery.themeLabel")}</Text>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs }}>
        {UI_TOKEN_THEME_META.map(meta => chip(
          `theme:${meta.id}`,
          themeLabel(meta.id),
          (themeOverride ?? "minimal-tool") === meta.id,
          () => setThemeOverride(meta.id),
          undefined,
          <View style={{ flexDirection: "row", alignItems: "center", gap: 2 }}>
            <View style={{ width: 9, height: 9, borderRadius: radius.full, backgroundColor: meta.canvas, borderWidth: hairline, borderColor: colors.border }} />
            <View style={{ width: 9, height: 9, borderRadius: radius.full, backgroundColor: meta.accent }} />
          </View>,
        ))}
      </View>
    </View> : null}
    <Pressable accessibilityRole="checkbox" accessibilityState={{ checked: pureDraw }} accessibilityLabel={t("designGallery.pureDrawMode")}
      onPress={() => { setPureDrawTouched(true); setPureDraw(value => !value); }}
      style={state => {
        const { pressed, hovered } = hoverable(state);
        return {
          flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: isCompact ? control.compactLg : undefined, paddingHorizontal: space.md, paddingVertical: space.sm,
          borderRadius: radius.md, borderWidth: hairline,
          borderColor: pureDraw ? toneColor(theme, "accent", "line") : hovered ? colors.foregroundMuted : colors.border,
          backgroundColor: pureDraw ? accentSoft : pressed || hovered ? colors.surface2 : colors.surface1,
        };
      }}>
      <Icon name={pureDraw ? "CheckSquare" : "Square"} size={iconSize.md} color={pureDraw ? accentMark : colors.foregroundMuted} />
      <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
        <Text style={{ color: colors.foreground, fontSize: fontSize.small, fontWeight: "500" }}>{t("designGallery.pureDrawMode")}</Text>
        <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{t("designGallery.pureDrawHint")}</Text>
      </View>
    </Pressable>
    {!isCompact ? projectSection : null}
    <View style={{ gap: space.xs }}>
      <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "500" }}>{t("designGallery.taskLabel")}</Text>
      <Pressable accessibilityRole="button" accessibilityLabel={t("designGallery.taskPickerLabel")} onPress={() => setTaskPickerOpen(value => !value)}
        style={state => ({ flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: rowHeight, paddingHorizontal: space.md, borderRadius: radius.md,
          borderWidth: hairline, borderColor: taskPickerOpen ? colors.accent : hoverable(state).hovered ? colors.foregroundMuted : colors.border, backgroundColor: colors.surface2 })}>
        <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.small }}>{selectedTask?.title ?? t("designGallery.noTaskHint")}</Text>
        <Icon name={taskPickerOpen ? "ChevronUp" : "ChevronDown"} size={iconSize.md} color={colors.foregroundMuted} />
      </Pressable>
      {taskPickerOpen ? <View style={{ gap: space.xs }}>
        {sortTasks.length > 8 ? (
          <SearchField theme={theme} value={taskSearch} onChangeText={setTaskSearch} grow={false} />
        ) : null}
        {[{ id: null as string | null, title: t("designGallery.noTaskHint") }, ...filteredTasks.map(task => ({ id: task.id, title: task.title }))].map(item =>
          <Pressable key={item.id ?? "none"} accessibilityRole="button" accessibilityLabel={item.title} onPress={() => { setNoteId(item.id); setTaskPickerOpen(false); }}
            style={state => {
              const { pressed, hovered } = hoverable(state);
              return { flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: rowHeight, paddingHorizontal: space.md, borderRadius: radius.md,
                borderWidth: hairline, borderColor: noteId === item.id ? colors.accent : hovered ? colors.foregroundMuted : colors.border, backgroundColor: noteId === item.id ? accentSoft : pressed || hovered ? colors.surface2 : colors.surface1 };
            }}>
            <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.small }}>{item.title}</Text>
            {noteId === item.id ? <Icon name="Check" size={iconSize.md} color={accentMark} /> : null}
          </Pressable>)}
      </View> : null}
    </View>
    <View style={{ gap: space.xs }}>
      <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "500" }}>{t("designGallery.agentLabel")}</Text>
      <Pressable accessibilityRole="button" accessibilityLabel={t("designGallery.agentLabel")} aria-expanded={agentOpen} onPress={() => setAgentOpen(value => !value)}
        style={state => ({ flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: rowHeight, paddingHorizontal: space.md, borderRadius: radius.md,
          borderWidth: hairline, borderColor: agentOpen ? colors.accent : hoverable(state).hovered ? colors.foregroundMuted : colors.border, backgroundColor: agentOpen ? accentSoft : colors.surface2 })}>
        <Icon name="Bot" size={iconSize.md} color={colors.foregroundMuted} />
        <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.small, fontWeight: "500" }}>{selectedAgent ? agentDisplayName(selectedAgent) : t("designGallery.agentDefault")}</Text>
        <Icon name={agentOpen ? "ChevronUp" : "ChevronDown"} size={iconSize.md} color={colors.foregroundMuted} />
      </Pressable>
      {agentOpen ? <View style={{ borderRadius: radius.lg, borderWidth: hairline, borderColor: colors.border, backgroundColor: colors.surface0, overflow: "hidden" }}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("launchUi.agentDefault")}
          accessibilityState={{ selected: profileId === null, disabled: busy }}
          {...aria({ selected: profileId === null })}
          disabled={busy}
          onPress={() => { if (!busy) { setProfileId(null); setAgentOpen(false); } }}
          style={state => {
            const { pressed, hovered } = hoverable(state);
            return { paddingHorizontal: space.md, paddingVertical: 10, gap: 3, backgroundColor: profileId === null ? accentSoft : pressed || hovered ? colors.surface1 : "transparent", opacity: busy ? 0.6 : 1 };
          }}
        >
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
            <Icon name="Bot" size={iconSize.md} color={profileId === null ? accentMark : colors.foregroundMuted} />
            <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.body, fontWeight: "600" }}>{t("launchUi.agentDefault")}</Text>
            {profileId === null ? <Icon name="Check" size={iconSize.lg} color={accentMark} /> : null}
          </View>
          <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{t("agentPicker.defaultHint")}</Text>
        </Pressable>
        {agents.map(agent => {
          const selected = profileId === agent.id;
          const name = agentDisplayName(agent);
          const meta = agentMetaLine(agent);
          const notes = agent.notes?.trim();
          return <View key={agent.id}>
            <View style={{ height: hairline, backgroundColor: colors.border }} />
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={name}
              accessibilityState={{ selected, disabled: busy }}
              {...aria({ selected })}
              disabled={busy}
              onPress={() => { if (!busy) { setProfileId(agent.id); setAgentOpen(false); } }}
              style={state => {
                const { pressed, hovered } = hoverable(state);
                return { paddingHorizontal: space.md, paddingVertical: 10, gap: 3, backgroundColor: selected ? accentSoft : pressed || hovered ? colors.surface1 : "transparent", opacity: busy ? 0.6 : 1 };
              }}
            >
              <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
                <Icon name="Bot" size={iconSize.md} color={selected ? accentMark : colors.foregroundMuted} />
                <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.body, fontWeight: "600" }}>{name}</Text>
                {selected ? <Icon name="Check" size={iconSize.lg} color={accentMark} /> : null}
              </View>
              {meta ? <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{meta}</Text> : null}
              {notes ? <Text numberOfLines={2} style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 17, opacity: 0.82 }}>{notes}</Text> : null}
            </Pressable>
          </View>;
        })}
        {options.isPending ? <View accessibilityRole="progressbar" accessibilityLabel={t("launchUi.loading")} style={{ flexDirection: "row", alignItems: "center", gap: space.sm, paddingHorizontal: space.md, paddingVertical: space.md, borderTopWidth: agents.length ? hairline : 0, borderTopColor: colors.border }}>
          <ActivityIndicator size="small" color={colors.foregroundMuted} />
          <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{t("launchUi.loading")}</Text>
        </View> : null}
        {options.isError ? <View style={{ gap: space.sm, paddingHorizontal: space.md, paddingVertical: space.md, borderTopWidth: agents.length ? hairline : 0, borderTopColor: colors.border }}>
          <Text style={{ color: toneColor(theme, "danger", "text"), fontSize: fontSize.meta }}>{errorMessage(options.error, t("launchUi.requestFailed"))}</Text>
          <Button theme={theme} label={t("launchUi.reload")} icon="RefreshCw" size="sm" compact={isCompact} onPress={() => void options.refetch()} />
        </View> : null}
      </View> : null}
    </View>
  </>;
  return (
    <AdaptiveModal
      theme={theme}
      title={t("designGallery.newDesignTitle")}
      open={open}
      onOpenChange={value => { if (!value && !busy) onClose(); }}
      scrollable={false}
      layer="MODAL"
      dismissible={!busy}
      contentContainerStyle={{ padding: 0, gap: 0 }}
    >
      <KAV {...kavProps} style={{ flex: 1, minHeight: 0 }}>
        {/* Single vertical ScrollView for the entire form; task & agent pickers expand inline to prevent nested-scroll jank. */}
        <ScrollView style={{ flex: 1, minHeight: 0 }} keyboardShouldPersistTaps="handled" contentContainerStyle={{ padding: space.lg, gap: space.md, paddingBottom: space.lg }}>
          <View
            testID="new-design-mode-switch"
            style={{
              flexDirection: "row",
              gap: 4,
              padding: 3,
              borderRadius: radius.md,
              borderWidth: hairline,
              borderColor: colors.border,
              backgroundColor: colors.surface1,
            }}
          >
            {([
              { id: "manual" as const, label: t("vNext.createModeManual"), icon: "PenTool" },
              { id: "ai" as const, label: t("vNext.createModeAi"), icon: "Sparkles" },
            ]).map(seg => {
              const selected = createMode === seg.id;
              return (
                <Pressable
                  key={seg.id}
                  testID={`new-design-mode-${seg.id}`}
                  accessibilityRole="tab"
                  accessibilityLabel={seg.label}
                  accessibilityState={{ selected }}
                  disabled={busy}
                  onPress={() => switchCreateMode(seg.id)}
                  style={state => {
                    const { pressed, hovered } = hoverable(state);
                    return {
                      flex: 1,
                      minHeight: isCompact ? control.compactSm : 34,
                      paddingHorizontal: space.sm,
                      flexDirection: "row",
                      alignItems: "center",
                      justifyContent: "center",
                      gap: 6,
                      borderRadius: radius.sm + 1,
                      borderWidth: hairline,
                      borderColor: selected ? toneColor(theme, "accent", "line") : "transparent",
                      backgroundColor: selected ? accentSoft : pressed || hovered ? colors.surface2 : "transparent",
                    };
                  }}
                >
                  <Icon name={seg.icon} size={iconSize.sm} color={selected ? accentMark : colors.foregroundMuted} />
                  <Text numberOfLines={1} style={{ flexShrink: 1, color: selected ? colors.foreground : colors.foregroundMuted, fontSize: fontSize.small, fontWeight: selected ? "600" : "500" }}>
                    {seg.label}
                  </Text>
                </Pressable>
              );
            })}
          </View>
          {error ? <Banner theme={theme} tone="danger" message={error} /> : null}
          {createMode === "manual" ? <>
            <TextField
              key="manual-title"
              theme={theme}
              label={t("vNext.manualTitleLabel")}
              value={manualTitle}
              onChangeText={setManualTitle}
              placeholder={t("vNext.manualTitlePlaceholder")}
              autoFocus
            />
            <TextField
              theme={theme}
              label={t("vNext.manualBoardLabel")}
              value={manualBoardTitle}
              onChangeText={setManualBoardTitle}
              placeholder={t("vNext.manualBoardPlaceholder")}
            />
            <View style={{ gap: space.xs }}>
              <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "500" }}>{t("entityGraph.templatePickerLabel")}</Text>
              <View testID="new-design-template-picker" style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs }}>
                {chip("manual-tpl:blank", t("entityGraph.templateBlank"), manualTemplateId === null, () => setManualTemplateId(null))}
                {availableTemplates.map(tpl =>
                  chip(`manual-tpl:${tpl.id}`, tpl.name, manualTemplateId === tpl.id, () => {
                    setManualTemplateId(tpl.id);
                    setManualArchetype(tpl.archetype);
                  }),
                )}
              </View>
            </View>
            <View style={{ gap: space.xs }}>
              <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "500" }}>{t("designGallery.archetypeLabel")}</Text>
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs }}>
                {([
                  { id: "ui" as const, label: t("designGallery.archetypeUi") },
                  { id: "diagram" as const, label: t("designGallery.archetypeDiagram") },
                  { id: "spec" as const, label: t("designGallery.archetypeSpec") },
                ]).map(opt => chip(`manual-arch:${opt.id}`, opt.label, manualArchetype === opt.id, () => setManualArchetype(opt.id)))}
              </View>
            </View>
            {projectSection}
            <View style={{ gap: space.xs }}>
              <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "500" }}>{t("designGallery.taskLabel")}</Text>
              <Pressable
                testID="new-design-manual-tasks-toggle"
                accessibilityRole="button"
                accessibilityLabel={t("designGallery.taskPickerLabel")}
                onPress={() => setManualTaskPickerOpen(value => !value)}
                style={state => ({
                  flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: rowHeight, paddingHorizontal: space.md, borderRadius: radius.md,
                  borderWidth: hairline, borderColor: manualTaskPickerOpen ? colors.accent : hoverable(state).hovered ? colors.foregroundMuted : colors.border, backgroundColor: colors.surface2,
                })}
              >
                <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.small }}>{manualTasksSummary}</Text>
                <Icon name={manualTaskPickerOpen ? "ChevronUp" : "ChevronDown"} size={iconSize.md} color={colors.foregroundMuted} />
              </Pressable>
              {manualTaskPickerOpen ? <View style={{ gap: space.xs }}>
                {sortTasks.length > 5 ? (
                  <SearchField theme={theme} value={taskSearch} onChangeText={setTaskSearch} grow={false} />
                ) : null}
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={t("designGallery.noTaskHint")}
                  onPress={() => setManualTaskIds([])}
                  style={state => {
                    const { pressed, hovered } = hoverable(state);
                    const selected = manualTaskIds.length === 0;
                    return {
                      flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: rowHeight, paddingHorizontal: space.md, borderRadius: radius.md,
                      borderWidth: hairline, borderColor: selected ? colors.accent : hovered ? colors.foregroundMuted : colors.border,
                      backgroundColor: selected ? accentSoft : pressed || hovered ? colors.surface2 : colors.surface1,
                    };
                  }}
                >
                  <Icon name={manualTaskIds.length === 0 ? "CheckSquare" : "Square"} size={iconSize.md} color={manualTaskIds.length === 0 ? accentMark : colors.foregroundMuted} />
                  <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.small }}>{t("designGallery.noTaskHint")}</Text>
                </Pressable>
                {filteredTasks.map(task => {
                  const selected = manualTaskIds.includes(task.id);
                  return (
                    <Pressable
                      key={task.id}
                      accessibilityRole="button"
                      accessibilityLabel={task.title}
                      accessibilityState={{ selected }}
                      onPress={() => toggleManualTask(task.id)}
                      style={state => {
                        const { pressed, hovered } = hoverable(state);
                        return {
                          flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: rowHeight, paddingHorizontal: space.md, borderRadius: radius.md,
                          borderWidth: hairline, borderColor: selected ? colors.accent : hovered ? colors.foregroundMuted : colors.border,
                          backgroundColor: selected ? accentSoft : pressed || hovered ? colors.surface2 : colors.surface1,
                        };
                      }}
                    >
                      <Icon name={selected ? "CheckSquare" : "Square"} size={iconSize.md} color={selected ? accentMark : colors.foregroundMuted} />
                      <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.small }}>{task.title}</Text>
                    </Pressable>
                  );
                })}
              </View> : null}
            </View>
          </> : <>
            <TextField key="ai-brief" theme={theme} label={t("designGallery.briefLabel")} value={brief} onChangeText={setBrief} placeholder={t("designGallery.briefPlaceholder")} multiline minHeight={96} autoFocus />
            {isCompact ? <>
              {projectSection}
              <Pressable
                testID="new-design-advanced-toggle"
                accessibilityRole="button"
                accessibilityLabel={t("designGallery.advancedOptions")}
                accessibilityState={{ expanded: advancedOpen }}
                {...aria({ expanded: advancedOpen })}
                onPress={() => setAdvancedOpen(value => !value)}
                style={state => {
                  const { pressed, hovered } = hoverable(state);
                  return {
                    flexDirection: "row",
                    alignItems: "center",
                    gap: space.sm,
                    minHeight: control.compactMd,
                    paddingHorizontal: space.md,
                    borderRadius: radius.md,
                    borderWidth: hairline,
                    borderColor: hovered ? colors.foregroundMuted : colors.border,
                    backgroundColor: pressed || hovered ? colors.surface2 : colors.surface1,
                  };
                }}
              >
                <Icon name="SlidersHorizontal" size={iconSize.md} color={colors.foregroundMuted} />
                <Text style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.small, fontWeight: "500" }}>
                  {t("designGallery.advancedOptions")}
                </Text>
                <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, maxWidth: 130 }}>
                  {focusLabel(inferred.focus)}
                </Text>
                <Icon name={advancedOpen ? "ChevronUp" : "ChevronDown"} size={iconSize.md} color={colors.foregroundMuted} />
              </Pressable>
              {advancedOpen ? advancedSections : null}
            </> : advancedSections}
          </>}
        </ScrollView>
        <View style={{ flexShrink: 0, flexDirection: "row", gap: space.sm, paddingHorizontal: space.lg, paddingVertical: space.md, borderTopWidth: hairline, borderTopColor: colors.border, backgroundColor: colors.surface0 }}>
          <Button theme={theme} label={t("designGallery.newDesignCancel")} size="lg" compact={isCompact} grow disabled={busy} onPress={onClose} />
          <Button
            theme={theme}
            label={createMode === "manual" ? t("vNext.manualCreateSubmit") : t("designGallery.newDesignSubmit")}
            size="lg"
            variant="primary"
            compact={isCompact}
            grow
            busy={busy}
            disabled={busy || (createMode === "manual" ? !manualTitle.trim() : !brief.trim())}
            onPress={() => void submit()}
          />
        </View>
      </KAV>
    </AdaptiveModal>
  );
}

export function resolveDesignFocus(focus: DesignFocusRequest, designs: readonly DesignLibraryEntryView[]): DesignLibraryEntryView | null {
  if (focus.design) {
    return designs.find(design => design.key === focus.design!.key && design.slug === focus.design!.slug) ?? focus.design;
  }
  const real = designs.filter(design => design.kind !== "report" && design.key !== "reports");
  if (focus.designKey && focus.slug) {
    const exact = real.find(design => design.key === focus.designKey && design.slug === focus.slug);
    if (exact) return exact;
  }
  if (focus.noteId) {
    const owned = real
      .filter(design => design.noteId === focus.noteId || Boolean(design.taskIds?.includes(focus.noteId!)) || design.key === focus.noteId || design.key === `note-${focus.noteId}`)
      .sort((a, b) => (b.updatedAt ?? b.createdAt ?? "").localeCompare(a.updatedAt ?? a.createdAt ?? ""));
    return (focus.slug ? owned.find(design => design.slug === focus.slug && (!focus.designKey || design.key === focus.designKey)) : undefined)
      ?? (focus.slug ? owned.find(design => design.slug === focus.slug) : undefined)
      ?? owned[0]
      ?? null;
  }
  if (focus.slug) {
    return (focus.designKey ? real.find(design => design.key === focus.designKey && design.slug === focus.slug) : undefined)
      ?? real.find(design => design.slug === focus.slug)
      ?? null;
  }
  return null;
}

const resolveDesign = resolveDesignFocus;

type DesignCanvasOverlayHostProps = {
  theme: PluginTheme;
  hostId?: string;
  focus: DesignFocusRequest | null;
  designs: readonly DesignLibraryEntryView[];
  pending: boolean;
  compact?: boolean;
  layer?: ZIndexLayer;
  openAgent?(agentId: string): void;
  onClose(): void;
};

/** Full-screen canvas over the board; closing returns straight to the view it was opened from. */
export function DesignCanvasOverlayHost(props: DesignCanvasOverlayHostProps) {
  if (!props.focus) return null;
  return <DesignCanvasOverlayHostContent {...props} focus={props.focus} />;
}

function DesignCanvasOverlayHostContent({ theme, hostId = "default", focus, designs, pending, compact, layer, openAgent, onClose }: Omit<DesignCanvasOverlayHostProps, "focus"> & { focus: DesignFocusRequest }) {
  const { colors } = theme;
  const resolvedHostId = hostId || "default";
  const toast = useToast();
  const queryClient = useQueryClient();
  const updateMeta = useRpc(designLibraryUpdateMetaRpc);
  const { width } = useWindowDimensions();
  const [renameTarget, setRenameTarget] = useState<{ design: DesignLibraryEntryView; title: string } | null>(null);
  const [fullscreen, setFullscreen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const design = resolveDesign(focus, designs);
  const narrow = compact ?? (width > 0 && width < 900);
  const desktop = !narrow && isWeb();
  if (!design) {
    return (
      <OverlayModalShell
        theme={theme}
        title={t("boot.designTitle")}
        icon="Palette"
        size="canvas"
        layer={layer}
        compact={narrow}
        open
        onClose={onClose}
        scroll={false}
      >
        <View style={{ flex: 1, justifyContent: "center", backgroundColor: colors.surface0 }}>
          {pending ? (
            <Text style={{ textAlign: "center", color: colors.foregroundMuted, fontSize: fontSize.small }}>
              {t("designGallery.loading")}
            </Text>
          ) : (
            <EmptyState
              theme={theme}
              icon="Palette"
              tone="neutral"
              title={t("designs.noLaunch")}
              action={{ label: t("board.backToNotes"), icon: "ChevronLeft", onPress: onClose }}
            />
          )}
        </View>
      </OverlayModalShell>
    );
  }
  const saveRename = async () => {
    if (!renameTarget || busy) return;
    setBusy(true); setError(null);
    try {
      const outcome = await saveDesignRename({
        design: renameTarget.design,
        title: renameTarget.title,
        hostId: resolvedHostId,
        updateMeta,
        queryClient,
        toast,
      });
      if (outcome.ok) setRenameTarget(null);
      else setError(outcome.error);
    } finally { setBusy(false); }
  };
  const canvasTitle = designDisplayTitle(design);
  const canvas = <DesignCanvasView theme={theme} hostId={resolvedHostId} entry={design} compact={desktop ? false : narrow} openAgent={openAgent}
    initialReportId={focus.reportId ?? null} initialArtboardId={focus.artboardId ?? null}
    onClose={onClose} {...(desktop ? { onEscape: onClose, fullscreen, onToggleFullscreen: () => setFullscreen(value => !value) } : {})}
    {...(design.kind === "report" ? {} : { onRenameDesign: () => { setError(null); setRenameTarget({ design, title: canvasTitle }); } })} />;
  const rename = <DesignRenameModal theme={theme} target={renameTarget} error={error} busy={busy}
    onClose={() => setRenameTarget(null)}
    onTitleChange={title => setRenameTarget(current => current ? { ...current, title } : current)}
    onSave={() => void saveRename()} />;
  return (
    <OverlayModalShell
      theme={theme}
      title={canvasTitle}
      size="canvas"
      layer={layer}
      bare
      compact={narrow}
      fullscreen={fullscreen}
      disabled={renameTarget !== null}
      open
      onClose={onClose}
    >
      <View style={{ flex: 1, minHeight: 0, minWidth: 0 }}>{canvas}</View>
      {rename}
    </OverlayModalShell>
  );
}
