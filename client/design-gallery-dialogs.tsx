import { t } from "../shared/text";
import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon, Modal, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Platform, Pressable, SafeAreaView, Text, View, useWindowDimensions } from "react-native";
import type { DesignArchetype } from "../shared/canvas/design";
import { inferDesignIntent, type DesignIntentFocus } from "../shared/canvas/intent";
import { UI_TOKEN_THEME_META, type UiTokenTheme } from "../shared/canvas/themes";
import type { DesignLibraryEntryView } from "../shared/report";
import { designLibraryCleanRpc, designLibraryStartDesignRpc, designLibraryUpdateMetaRpc } from "../shared/report-rpc";
import { launchOptionsRpc } from "../shared/launch";
import { INBOX_PROJECT_ID, type BoardItem } from "../shared/board";
import { sanitizeDesignLabel, sanitizeDisplayTitle } from "../shared/display-labels";
import type { Pool } from "../shared/taxonomy";
import { Banner, Button, EmptyState, IconButton, ProjectMark, TextField, fontSize, hairline, isDarkTheme, radius, space, toneColor, withAlpha } from "./kit";
import { AgentPickerList, agentDisplayName } from "./agent-picker";
import { DesignCanvasView } from "./design-canvas-view";
import { DesktopDesignModalShell, portal } from "./design-modal-shell";
import type { DesignFocusRequest } from "./board-controller";

type Interaction = { pressed: boolean; hovered?: boolean };
const hoverable = (state: unknown) => state as Interaction;

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

function designDisplayTitle(design: Pick<DesignLibraryEntryView, "title" | "slug" | "key">): string {
  return sanitizeDesignLabel(
    { title: design.title, slug: design.slug, key: design.key },
    t("designs.cardUntitled"),
  );
}

export function DesignRenameModal({ theme, target, error, busy, onClose, onTitleChange, onSave }: {
  theme: PluginTheme;
  target: { design: DesignLibraryEntryView; title: string } | null;
  error: string | null; busy: boolean;
  onClose(): void; onTitleChange(title: string): void; onSave(): void;
}) {
  return <Modal title={t("designLibrary.renameDesign")} open={target !== null} onOpenChange={value => { if (!value && !busy) onClose(); }}>
    <Modal.Content contentContainerStyle={{ padding: space.lg, gap: space.md }}>
      {target ? <>
        {error ? <Banner theme={theme} tone="danger" message={error} /> : null}
        <TextField theme={theme} label={t("designLibrary.renameDesign")} value={target.title} onChangeText={onTitleChange} placeholder={t("designLibrary.renameDesign")} />
        <View style={{ flexDirection: "row", gap: space.sm }}>
          <Button theme={theme} label={t("designLibrary.cancel")} grow disabled={busy} onPress={onClose} />
          <Button theme={theme} label={t("designLibrary.save")} grow variant="primary" busy={busy} disabled={busy} onPress={onSave} />
        </View>
      </> : null}
    </Modal.Content>
  </Modal>;
}

/** One modal for a card's ⋯ menu and its forms; nested native modals are never stacked. */
export function DesignCardMenu({ theme, design, initialStep = "menu", pools, tasks, poolNameOf, onClose, onOpenCanvas, onExport }: {
  theme: PluginTheme;
  design: DesignLibraryEntryView | null;
  initialStep?: "menu" | "status";
  pools: readonly Pool[];
  tasks: readonly BoardItem[];
  poolNameOf(design: DesignLibraryEntryView): string;
  onClose(): void;
  onOpenCanvas(design: DesignLibraryEntryView): void;
  onExport(design: DesignLibraryEntryView): void;
}) {
  const { colors } = theme;
  const toast = useToast();
  const queryClient = useQueryClient();
  const updateMeta = useRpc(designLibraryUpdateMetaRpc);
  const cleanDesign = useRpc(designLibraryCleanRpc);
  const [step, setStep] = useState<"menu" | "status" | "rename" | "project" | "task" | "delete">(initialStep);
  const [title, setTitle] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const designId = design ? `${design.key}/${design.slug}` : "";
  useEffect(() => {
    if (!design) return;
    setStep(initialStep); setTitle(designDisplayTitle(design)); setBusy(false); setError(null);
  }, [designId, initialStep]);

  if (!design) return null;
  const sortTasks = [...tasks].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const invalidate = () => Promise.all([
    queryClient.invalidateQueries({ queryKey: ["project-notes", "design-library", "list"] }),
    queryClient.invalidateQueries({ queryKey: ["project-notes", "design"] }),
  ]);
  const runMeta = async (
    patch: { title?: string; poolId?: string | null; noteId?: string | null; lifecycleState?: "drafting" | "in_review" | "approved" | "implementing" | "delivered" | "revising"; archived?: boolean | null },
    toastKey: "designLibrary.renamed" | "designGallery.metaUpdated" | "designGallery.statusUpdated",
  ) => {
    if (busy) return;
    setBusy(true); setError(null);
    try {
      await updateMeta({ key: design.key, slug: design.slug, ...patch });
      await invalidate();
      toast.show(t(toastKey), { variant: "success" });
      onClose();
    } catch (failure) {
      setError(errorMessage(failure, t("designGallery.metaFailed")));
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
  const canBackToMenu = initialStep === "menu" && step !== "menu";
  const backBar = canBackToMenu ? <View style={{ paddingHorizontal: space.sm, paddingBottom: space.xs }}>
    <Pressable accessibilityRole="button" accessibilityLabel={t("designGallery.backToMenu")} disabled={busy}
      onPress={() => { setError(null); setStep("menu"); }}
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
  const currentLifecycle = design.lifecycleState === "in_review"
    || design.lifecycleState === "approved"
    || design.lifecycleState === "implementing"
    || design.lifecycleState === "delivered"
    || design.lifecycleState === "revising"
    ? design.lifecycleState : "drafting";
  const currentStatusLabel = design.archived ? t("designGallery.statusArchived")
    : currentLifecycle === "in_review" ? t("designLibrary.badgePending")
      : currentLifecycle === "delivered" ? t("designGallery.statusDelivered")
        : currentLifecycle === "implementing" ? t("designGallery.statusImplementing")
          : currentLifecycle === "approved" ? t("designGallery.statusApproved")
            : currentLifecycle === "revising" ? t("designGallery.statusRevising")
              : t("designLibrary.badgeDrafting");
  const statusOptions: Array<{
    key: string;
    label: string;
    desc: string;
    tone: "neutral" | "warning" | "info" | "accent" | "success";
    selected: boolean;
    patch: { lifecycleState?: "drafting" | "in_review" | "approved" | "implementing" | "delivered" | "revising"; archived?: boolean };
  }> = [
    { key: "drafting", label: t("designLibrary.badgeDrafting"), desc: t("designGallery.statusDraftingDesc"), tone: "neutral", selected: !design.archived && currentLifecycle === "drafting", patch: { lifecycleState: "drafting", archived: false } },
    { key: "in_review", label: t("designLibrary.badgePending"), desc: t("designGallery.statusInReviewDesc"), tone: "warning", selected: !design.archived && currentLifecycle === "in_review", patch: { lifecycleState: "in_review", archived: false } },
    { key: "revising", label: t("designGallery.statusRevising"), desc: t("designGallery.statusRevisingDesc"), tone: "info", selected: !design.archived && currentLifecycle === "revising", patch: { lifecycleState: "revising", archived: false } },
    { key: "approved", label: t("designGallery.statusApproved"), desc: t("designGallery.statusApprovedDesc"), tone: "success", selected: !design.archived && currentLifecycle === "approved", patch: { lifecycleState: "approved", archived: false } },
    { key: "implementing", label: t("designGallery.statusImplementing"), desc: t("designGallery.statusImplementingDesc"), tone: "accent", selected: !design.archived && currentLifecycle === "implementing", patch: { lifecycleState: "implementing", archived: false } },
    { key: "delivered", label: t("designGallery.statusDelivered"), desc: t("designGallery.statusDeliveredDesc"), tone: "success", selected: !design.archived && currentLifecycle === "delivered", patch: { lifecycleState: "delivered", archived: false } },
    { key: "archived", label: t("designGallery.statusArchived"), desc: t("designGallery.statusArchivedDesc"), tone: "neutral", selected: Boolean(design.archived), patch: { archived: true } },
  ];
  const displayTitle = designDisplayTitle(design);
  const titleText = step === "status" ? t("designGallery.changeStatus") : step === "rename" ? t("designGallery.renameTitle")
    : step === "project" ? t("designGallery.changeProject") : step === "task" ? t("designGallery.linkTask")
      : step === "delete" ? t("designGallery.deleteTitle") : displayTitle;
  const projectName = sanitizeDisplayTitle(poolNameOf(design)) ?? t("designGallery.unassigned");
  const taskTitle = sanitizeDisplayTitle(design.noteTitle) ?? (design.noteId ? t("designGallery.linkedTask") : "");

  return <Modal title={titleText} open onOpenChange={value => { if (!value && !busy) onClose(); }}>
    <Modal.Content contentContainerStyle={{ padding: space.sm, gap: space.xs }}>
      {backBar}
      {error ? <View style={{ paddingHorizontal: space.sm, paddingBottom: space.xs }}><Banner theme={theme} tone="danger" message={error} onDismiss={() => setError(null)} /></View> : null}
      {step === "menu" ? <>
        <View style={{ paddingHorizontal: space.md, paddingBottom: space.sm }}>
          <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>
            {t("designGallery.menuSubtitle", { project: projectName, task: taskTitle || t("designGallery.noTaskHint") })}
          </Text>
        </View>
        {row("open", t("designGallery.openCanvas"), "Maximize2", () => { onClose(); onOpenCanvas(design); })}
        {row("status", t("designGallery.changeStatus"), "SlidersHorizontal", () => { setError(null); setStep("status"); }, { trailing: currentStatusLabel })}
        {row("rename", t("designGallery.rename"), "Pencil", () => { setError(null); setTitle(displayTitle); setStep("rename"); })}
        {row("project", t("designGallery.changeProject"), "FolderInput", () => { setError(null); setStep("project"); }, { trailing: projectName })}
        {row("task", t("designGallery.linkTask"), "Link", () => { setError(null); setStep("task"); }, { trailing: taskTitle || t("designGallery.noTaskHint") })}
        {row("export", t("designGallery.exportShare"), "Share2", () => { onClose(); onExport(design); })}
        <View style={{ height: hairline, backgroundColor: colors.border, marginVertical: space.xs }} />
        {row("delete", t("designGallery.deleteDesign"), "Trash2", () => { setError(null); setStep("delete"); }, { tone: "danger" })}
      </> : null}
      {step === "status" ? <View style={{ paddingHorizontal: space.md, paddingBottom: space.sm, gap: space.xs + 2 }}>
        <View style={{ paddingHorizontal: space.sm + 2, paddingVertical: space.xs + 2, borderRadius: radius.md, backgroundColor: colors.surface1, borderWidth: hairline, borderColor: withAlpha(colors.border, 0.8), flexDirection: "row", alignItems: "center", gap: space.sm }}>
          <Icon name="Info" size={14} color={colors.foregroundMuted} />
          <Text style={{ flex: 1, color: colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 17 }}>
            {t("designGallery.changeStatusHint")}
          </Text>
        </View>
        {statusOptions.map(item => {
          const dark = isDarkTheme(theme);
          const tinted = item.tone !== "neutral";
          const dotColor = tinted ? toneColor(theme, item.tone, "mark") : colors.foregroundMuted;
          const activeBorder = tinted ? toneColor(theme, item.tone, "line") : colors.foregroundMuted;
          const activeBg = tinted ? toneColor(theme, item.tone, "soft") : colors.surface2;
          const checkColor = tinted ? toneColor(theme, item.tone, "mark") : colors.foreground;
          return <Pressable key={item.key} testID={`design-status-option-${item.key}`} accessibilityRole="button" accessibilityLabel={item.label}
            accessibilityState={{ selected: item.selected }} disabled={busy}
            onPress={() => void runMeta(item.patch, "designGallery.statusUpdated")}
            style={state => {
              const { pressed, hovered } = hoverable(state);
              return {
                flexDirection: "row", alignItems: "center", gap: space.sm + 2, minHeight: 48, paddingHorizontal: space.md, paddingVertical: space.xs + 2, borderRadius: radius.md,
                borderWidth: hairline,
                borderColor: item.selected ? activeBorder : hovered ? withAlpha(colors.foreground, dark ? 0.22 : 0.18) : colors.border,
                backgroundColor: item.selected ? activeBg : pressed || hovered ? colors.surface2 : colors.surface1,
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
      {step === "task" ? <View style={{ paddingHorizontal: space.md, paddingBottom: space.sm, gap: space.xs }}>
        {option("task:none", t("designGallery.noTask"), !design.noteId, () => void runMeta({ noteId: null, ...(design.poolId ? { poolId: design.poolId } : {}) }, "designGallery.metaUpdated"))}
        {sortTasks.map(task => option(`task:${task.id}`, task.title, design.noteId === task.id, () => void runMeta({ noteId: task.id }, "designGallery.metaUpdated")))}
      </View> : null}
      {step === "delete" ? <View style={{ paddingHorizontal: space.md, paddingBottom: space.sm, gap: space.md }}>
        <Banner theme={theme} tone="danger" message={t("designGallery.deleteMessage", { title: displayTitle })} />
        <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 18 }}>{t("designGallery.deleteHint")}</Text>
        <View style={{ flexDirection: "row", gap: space.sm }}>
          <Button theme={theme} label={t("designLibrary.cancel")} grow disabled={busy} onPress={() => setStep("menu")} />
          <Button theme={theme} label={t("designGallery.deleteConfirm")} icon="Trash2" tone="danger" grow busy={busy} disabled={busy} onPress={() => void removeDesign()} />
        </View>
      </View> : null}
    </Modal.Content>
  </Modal>;
}

export function NewDesignDialog({ theme, open, compact, defaultPoolId, initialBrief, pools, tasks, openAgent, onClose }: {
  theme: PluginTheme;
  open: boolean;
  compact?: boolean;
  defaultPoolId: string | null;
  initialBrief?: string;
  pools: readonly Pool[];
  tasks: readonly BoardItem[];
  openAgent?(agentId: string): void;
  onClose(): void;
}) {
  const { colors } = theme;
  const { width } = useWindowDimensions();
  const isCompact = compact ?? (width > 0 && width < 560);
  const toast = useToast();
  const queryClient = useQueryClient();
  const startDesign = useRpc(designLibraryStartDesignRpc);
  const optionsRpc = useRpc(launchOptionsRpc);
  const [brief, setBrief] = useState("");
  const [archetypeOverride, setArchetypeOverride] = useState<DesignArchetype | "auto">("auto");
  const [focusOverride, setFocusOverride] = useState<DesignIntentFocus | null>(null);
  const [themeOverride, setThemeOverride] = useState<UiTokenTheme | null>(null);
  const [pureDraw, setPureDraw] = useState(false);
  const [pureDrawTouched, setPureDrawTouched] = useState(false);
  const [poolId, setPoolId] = useState<string | null>(defaultPoolId);
  const [noteId, setNoteId] = useState<string | null>(null);
  const [profileId, setProfileId] = useState<string | null>(null);
  const [agentOpen, setAgentOpen] = useState(false);
  const [taskPickerOpen, setTaskPickerOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!open) return;
    setBrief(initialBrief ?? ""); setArchetypeOverride("auto"); setFocusOverride(null); setThemeOverride(null); setPureDraw(false); setPureDrawTouched(false); setPoolId(defaultPoolId); setNoteId(null); setProfileId(null); setAgentOpen(false); setTaskPickerOpen(false); setBusy(false); setError(null);
  }, [open, defaultPoolId, initialBrief]);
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
  const options = useQuery({
    queryKey: ["project-notes", "launch-options", "design-gallery", repoId],
    enabled: open,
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
  const sortTasks = [...tasks].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const selectedTask = noteId ? sortTasks.find(task => task.id === noteId) ?? null : null;
  const selectedAgent = agents.find(agent => agent.id === profileId);
  const submit = async () => {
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
      await queryClient.invalidateQueries({ queryKey: ["project-notes", "design-library", "list"] });
      toast.show(t("designGallery.startedToast"), { variant: "success" });
      onClose();
      if (result.agentId) openAgent?.(result.agentId);
    } catch (failure) {
      setError(errorMessage(failure, t("designGallery.startFailed")));
    } finally { setBusy(false); }
  };
  const chip = (key: string, label: string, selected: boolean, onPress: () => void, markName?: string, leading?: ReactNode) => <Pressable key={key} accessibilityRole="button" accessibilityLabel={label}
    accessibilityState={{ selected }} hitSlop={isCompact ? 4 : undefined} onPress={onPress}
    style={state => {
      const { pressed, hovered } = hoverable(state);
      return {
        minHeight: isCompact ? 44 : 34, paddingHorizontal: space.md, flexDirection: "row", alignItems: "center", gap: 6, borderRadius: radius.full, borderWidth: hairline,
        borderColor: selected ? toneColor(theme, "accent", "line") : hovered ? colors.foregroundMuted : colors.border,
        backgroundColor: selected ? toneColor(theme, "accent", "soft") : pressed || hovered ? colors.surface2 : colors.surface1,
      };
    }}>
    {leading ?? (markName ? <ProjectMark theme={theme} name={markName} size={14} /> : null)}
    <Text style={{ color: selected ? colors.foreground : colors.foregroundMuted, fontSize: fontSize.small, fontWeight: selected ? "600" : "400" }}>{label}</Text>
  </Pressable>;
  const dialogButton = (key: string, label: string, primary: boolean, disabled: boolean, onPress: () => void) => <Pressable key={key}
    accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ disabled, busy }} disabled={disabled} onPress={onPress}
    style={state => {
      const { pressed, hovered } = hoverable(state);
      return {
        flex: 1, minHeight: isCompact ? 44 : 42, alignItems: "center", justifyContent: "center", paddingHorizontal: space.md, borderRadius: radius.md,
        borderWidth: primary ? 0 : hairline, borderColor: hovered && !disabled ? colors.foregroundMuted : colors.border,
        backgroundColor: primary ? colors.accent : hovered && !disabled ? colors.surface1 : colors.surface2,
        opacity: disabled ? 0.45 : pressed ? 0.8 : 1,
      };
    }}>
    <Text numberOfLines={1} style={{ color: primary ? colors.accentForeground : colors.foreground, fontSize: fontSize.body, fontWeight: primary ? "600" : "400" }}>{label}</Text>
  </Pressable>;
  return <Modal title={t("designGallery.newDesignTitle")} open={open} onOpenChange={value => { if (!value && !busy) onClose(); }}>
    <Modal.Content scrollable={false} contentContainerStyle={{ padding: 0, gap: 0 }}>
      <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ padding: space.lg, gap: space.md, paddingBottom: space.xl }}>
        {error ? <Banner theme={theme} tone="danger" message={error} /> : null}
        <TextField theme={theme} label={t("designGallery.briefLabel")} value={brief} onChangeText={setBrief} placeholder={t("designGallery.briefPlaceholder")} multiline minHeight={96} autoFocus />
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
                <View style={{ width: 9, height: 9, borderRadius: 99, backgroundColor: meta.canvas, borderWidth: hairline, borderColor: colors.border }} />
                <View style={{ width: 9, height: 9, borderRadius: 99, backgroundColor: meta.accent }} />
              </View>,
            ))}
          </View>
        </View> : null}
        <Pressable accessibilityRole="checkbox" accessibilityState={{ checked: pureDraw }} accessibilityLabel={t("designGallery.pureDrawMode")}
          onPress={() => { setPureDrawTouched(true); setPureDraw(value => !value); }}
          style={state => {
            const { pressed, hovered } = hoverable(state);
            return {
              flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: isCompact ? 44 : undefined, paddingHorizontal: space.md, paddingVertical: space.sm,
              borderRadius: radius.md, borderWidth: hairline,
              borderColor: pureDraw ? toneColor(theme, "accent", "line") : hovered ? colors.foregroundMuted : colors.border,
              backgroundColor: pureDraw ? toneColor(theme, "accent", "soft") : pressed || hovered ? colors.surface2 : colors.surface1,
            };
          }}>
          <Icon name={pureDraw ? "CheckSquare" : "Square"} size={15} color={pureDraw ? toneColor(theme, "accent", "mark") : colors.foregroundMuted} />
          <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
            <Text style={{ color: colors.foreground, fontSize: fontSize.small, fontWeight: "500" }}>{t("designGallery.pureDrawMode")}</Text>
            <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{t("designGallery.pureDrawHint")}</Text>
          </View>
        </Pressable>
        <View style={{ gap: space.xs }}>
          <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "500" }}>{t("designGallery.projectLabel")}</Text>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs }}>
            {chip("pool:none", t("designGallery.unassigned"), poolId === null, () => setPoolId(null))}
            {pools.map(pool => chip(`pool:${pool.id}`, pool.name, poolId === pool.id, () => setPoolId(pool.id), pool.name))}
          </View>
        </View>
        <View style={{ gap: space.xs }}>
          <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "500" }}>{t("designGallery.taskLabel")}</Text>
          <Pressable accessibilityRole="button" accessibilityLabel={t("designGallery.taskPickerLabel")} onPress={() => setTaskPickerOpen(value => !value)}
            style={{ flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: isCompact ? 44 : 38, paddingHorizontal: space.md, borderRadius: radius.md,
              borderWidth: hairline, borderColor: colors.border, backgroundColor: colors.surface2 }}>
            <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.small }}>{selectedTask?.title ?? t("designGallery.noTaskHint")}</Text>
            <Icon name={taskPickerOpen ? "ChevronUp" : "ChevronDown"} size={14} color={colors.foregroundMuted} />
          </Pressable>
          {taskPickerOpen ? <ScrollView nestedScrollEnabled style={{ maxHeight: 180 }} contentContainerStyle={{ gap: space.xs }}>
            {[{ id: null as string | null, title: t("designGallery.noTaskHint") }, ...sortTasks.map(task => ({ id: task.id, title: task.title }))].map(item =>
              <Pressable key={item.id ?? "none"} accessibilityRole="button" accessibilityLabel={item.title} onPress={() => { setNoteId(item.id); setTaskPickerOpen(false); }}
                style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: isCompact ? 44 : 38, paddingHorizontal: space.md, borderRadius: radius.md,
                  borderWidth: hairline, borderColor: noteId === item.id ? colors.accent : colors.border, backgroundColor: noteId === item.id ? toneColor(theme, "accent", "soft") : pressed ? colors.surface2 : colors.surface1 })}>
                <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.small }}>{item.title}</Text>
                {noteId === item.id ? <Icon name="Check" size={14} color={toneColor(theme, "accent", "mark")} /> : null}
              </Pressable>)}
          </ScrollView> : null}
        </View>
        <View style={{ gap: space.xs }}>
          <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "500" }}>{t("designGallery.agentLabel")}</Text>
          <Pressable accessibilityRole="button" accessibilityLabel={t("designGallery.agentLabel")} aria-expanded={agentOpen} onPress={() => setAgentOpen(value => !value)}
            style={{ flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: isCompact ? 44 : 38, paddingHorizontal: space.md, borderRadius: radius.md,
              borderWidth: hairline, borderColor: agentOpen ? colors.accent : colors.border, backgroundColor: agentOpen ? toneColor(theme, "accent", "soft") : colors.surface2 }}>
            <Icon name="Bot" size={15} color={colors.foregroundMuted} />
            <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.small, fontWeight: "500" }}>{selectedAgent ? agentDisplayName(selectedAgent) : t("designGallery.agentDefault")}</Text>
            <Icon name={agentOpen ? "ChevronUp" : "ChevronDown"} size={14} color={colors.foregroundMuted} />
          </Pressable>
          {agentOpen ? <AgentPickerList theme={theme} agents={agents} selectedId={profileId}
            onSelect={id => { setProfileId(id); setAgentOpen(false); }}
            loading={options.isPending} error={options.isError ? errorMessage(options.error, t("launchUi.requestFailed")) : null}
            onRetry={() => void options.refetch()} disabled={busy} maxHeight={280} /> : null}
        </View>
        <View style={{ flexDirection: "row", gap: space.sm }}>
          {dialogButton("cancel", t("designGallery.newDesignCancel"), false, busy, onClose)}
          {dialogButton("submit", t("designGallery.newDesignSubmit"), true, busy || !brief.trim(), () => void submit())}
        </View>
      </ScrollView>
    </Modal.Content>
  </Modal>;
}

function resolveDesign(focus: DesignFocusRequest, designs: readonly DesignLibraryEntryView[]): DesignLibraryEntryView | null {
  if (focus.design) {
    return designs.find(design => design.key === focus.design!.key && design.slug === focus.design!.slug) ?? focus.design;
  }
  const real = designs.filter(design => design.kind !== "report" && design.key !== "reports");
  if (focus.noteId) {
    const owned = real
      .filter(design => design.noteId === focus.noteId || Boolean(design.taskIds?.includes(focus.noteId!)) || design.key === focus.noteId || design.key === `note-${focus.noteId}`)
      .sort((a, b) => (b.updatedAt ?? b.createdAt ?? "").localeCompare(a.updatedAt ?? a.createdAt ?? ""));
    return (focus.slug ? owned.find(design => design.slug === focus.slug) : undefined) ?? owned[0] ?? null;
  }
  if (focus.slug) return real.find(design => design.slug === focus.slug) ?? null;
  return null;
}

/** Full-screen canvas over the board; closing returns straight to the view it was opened from. */
export function DesignCanvasOverlayHost({ theme, focus, designs, pending, compact, openAgent, onClose }: {
  theme: PluginTheme;
  focus: DesignFocusRequest | null;
  designs: readonly DesignLibraryEntryView[];
  pending: boolean;
  compact?: boolean;
  openAgent?(agentId: string): void;
  onClose(): void;
}) {
  const { colors } = theme;
  const toast = useToast();
  const queryClient = useQueryClient();
  const updateMeta = useRpc(designLibraryUpdateMetaRpc);
  const { width } = useWindowDimensions();
  const [renameTarget, setRenameTarget] = useState<{ design: DesignLibraryEntryView; title: string } | null>(null);
  const [fullscreen, setFullscreen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { if (!focus) setFullscreen(false); }, [focus]);
  const design = focus ? resolveDesign(focus, designs) : null;
  useEffect(() => {
    if (!focus) { setRenameTarget(null); setError(null); }
  }, [focus]);
  if (!focus) return null;
  const narrow = compact ?? (width > 0 && width < 900);
  const desktop = !narrow && Platform?.OS === "web";
  if (!design) {
    const empty = <>
      {pending ? <Text style={{ textAlign: "center", color: colors.foregroundMuted, fontSize: fontSize.small }}>{t("designGallery.loading")}</Text>
        : <EmptyState theme={theme} icon="LayoutGrid" tone="neutral" title={t("designs.noLaunch")}
          action={{ label: t("board.backToNotes"), icon: "ChevronLeft", onPress: onClose }} />}
    </>;
    if (desktop) {
      return <DesktopDesignModalShell theme={theme} title={t("boot.designTitle")} onClose={onClose}>
        <View style={{ flex: 1, minHeight: 0, backgroundColor: colors.surface0 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: 50, paddingHorizontal: 14, borderBottomWidth: hairline, borderBottomColor: colors.border, backgroundColor: colors.surface1 }}>
            <Icon name="Palette" size={16} color={toneColor(theme, "accent", "mark")} />
            <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.body, fontWeight: "600" }}>{t("boot.designTitle")}</Text>
            <IconButton theme={theme} icon="X" label={t("spacePanelUi.close")} onPress={onClose} />
          </View>
          <View style={{ flex: 1, justifyContent: "center" }}>{empty}</View>
        </View>
      </DesktopDesignModalShell>;
    }
    const narrowView = <View style={{ position: Platform?.OS === "web" ? "fixed" as never : "absolute" as const, top: 0, right: 0, bottom: 0, left: 0, zIndex: 100, backgroundColor: colors.surface0 }}>
      <SafeAreaView style={{ flex: 1, backgroundColor: colors.surface0 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs, paddingHorizontal: space.xs, paddingVertical: 2, borderBottomWidth: hairline, borderBottomColor: colors.border }}>
          <IconButton theme={theme} icon="ChevronLeft" size="sm" label={t("board.backToNotes")} onPress={onClose} />
        </View>
        <View style={{ flex: 1, justifyContent: "center" }}>{empty}</View>
      </SafeAreaView>
    </View>;
    return Platform?.OS === "web" ? portal(narrowView) : narrowView;
  }
  const saveRename = async () => {
    if (!renameTarget || busy) return;
    const next = renameTarget.title.trim();
    if (!next) { setError(t("designLibrary.nameRequired")); return; }
    setBusy(true); setError(null);
    try {
      await updateMeta({ key: renameTarget.design.key, slug: renameTarget.design.slug, title: next });
      await queryClient.invalidateQueries({ queryKey: ["project-notes", "design-library", "list"] });
      setRenameTarget(null);
      toast.show(t("designLibrary.renamed"), { variant: "success" });
    } catch (failure) {
      setError(errorMessage(failure, t("designLibrary.renameFailed")));
    } finally { setBusy(false); }
  };
  const canvasTitle = designDisplayTitle(design);
  const canvas = <DesignCanvasView theme={theme} entry={design} compact={desktop ? false : narrow} openAgent={openAgent}
    initialReportId={focus.reportId ?? null} initialArtboardId={focus.artboardId ?? null}
    onClose={onClose} {...(desktop ? { onEscape: onClose, fullscreen, onToggleFullscreen: () => setFullscreen(value => !value) } : {})}
    {...(design.kind === "report" ? {} : { onRenameDesign: () => { setError(null); setRenameTarget({ design, title: canvasTitle }); } })} />;
  const rename = <DesignRenameModal theme={theme} target={renameTarget} error={error} busy={busy}
    onClose={() => setRenameTarget(null)}
    onTitleChange={title => setRenameTarget(current => current ? { ...current, title } : current)}
    onSave={() => void saveRename()} />;
  if (desktop) {
    return <DesktopDesignModalShell theme={theme} title={canvasTitle} onClose={onClose} fullscreen={fullscreen} disabled={renameTarget !== null}>
      <View style={{ flex: 1, minHeight: 0, minWidth: 0 }}>{canvas}</View>
      {rename}
    </DesktopDesignModalShell>;
  }
  const narrowView = <View style={{ position: Platform?.OS === "web" ? "fixed" as never : "absolute" as const, top: 0, right: 0, bottom: 0, left: 0, zIndex: 100, backgroundColor: colors.surface0 }}>
    <SafeAreaView style={{ flex: 1, backgroundColor: colors.surface0 }}>
      <View style={{ flex: 1, minHeight: 0, minWidth: 0 }}>{canvas}</View>
    </SafeAreaView>
    {rename}
  </View>;
  return Platform?.OS === "web" ? portal(narrowView) : narrowView;
}
