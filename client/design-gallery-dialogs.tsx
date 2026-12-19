import { t } from "../shared/text";
import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon, Modal, ScrollView, useToast } from "@getpaseo/plugin/client/react-native";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { KeyboardAvoidingView, Platform, Pressable, SafeAreaView, StyleSheet, Text, View, useWindowDimensions } from "react-native";
import type { DesignLibraryEntryView } from "../shared/report";
import { designLibraryCleanRpc, designLibraryStartDesignRpc, designLibraryUpdateMetaRpc } from "../shared/report-rpc";
import { launchOptionsRpc } from "../shared/launch";
import type { BoardItem } from "../shared/board";
import type { Pool } from "../shared/taxonomy";
import { Banner, Button, EmptyState, IconButton, TextField, fontSize, hairline, radius, space, toneColor } from "./kit";
import { AgentPickerList } from "./agent-picker";
import { DesignCanvasView } from "./design-canvas-view";
import { DesktopDesignModalShell } from "./design-modal-shell";
import type { DesignFocusRequest } from "./board-controller";

const overlay = StyleSheet.create({ through: { pointerEvents: "box-none" } });

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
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
export function DesignCardMenu({ theme, design, pools, tasks, poolNameOf, onClose, onOpenCanvas, onExport }: {
  theme: PluginTheme;
  design: DesignLibraryEntryView | null;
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
  const [step, setStep] = useState<"menu" | "rename" | "project" | "task" | "delete">("menu");
  const [title, setTitle] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const designId = design ? `${design.key}/${design.slug}` : "";
  useEffect(() => {
    if (!design) return;
    setStep("menu"); setTitle(design.title); setBusy(false); setError(null);
  }, [designId]);

  if (!design) return null;
  const sortTasks = [...tasks].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const invalidate = () => queryClient.invalidateQueries({ queryKey: ["project-notes", "design-library", "list"] });
  const runMeta = async (patch: { title?: string; poolId?: string | null; noteId?: string | null }, toastKey: "designLibrary.renamed" | "designGallery.metaUpdated") => {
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
      style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: space.md, minHeight: 44, paddingHorizontal: space.md, borderRadius: radius.md,
        backgroundColor: pressed ? colors.surface1 : "transparent" })}>
      <Icon name={icon} size={16} color={options.tone === "danger" ? toneColor(theme, "danger", "mark") : colors.foregroundMuted} />
      <Text style={{ flex: 1, minWidth: 0, color, fontSize: fontSize.body }}>{label}</Text>
      {options.trailing ? <Text numberOfLines={1} style={{ maxWidth: "42%", color: colors.foregroundMuted, fontSize: fontSize.meta }}>{options.trailing}</Text> : null}
    </Pressable>;
  };
  const option = (key: string, label: string, selected: boolean, onPress: () => void, secondary?: string) => <Pressable key={key} accessibilityRole="button" accessibilityLabel={label}
    accessibilityState={{ selected }} disabled={busy} onPress={onPress}
    style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: 42, paddingHorizontal: space.md, borderRadius: radius.md,
      borderWidth: hairline, borderColor: selected ? colors.accent : colors.border, backgroundColor: selected ? toneColor(theme, "accent", "soft") : pressed ? colors.surface2 : colors.surface1 })}>
    <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
      <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: fontSize.small, fontWeight: selected ? "600" : "400" }}>{label}</Text>
      {secondary ? <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{secondary}</Text> : null}
    </View>
    {selected ? <Icon name="Check" size={14} color={toneColor(theme, "accent", "mark")} /> : null}
  </Pressable>;
  const titleText = step === "rename" ? t("designGallery.renameTitle") : step === "project" ? t("designGallery.changeProject")
    : step === "task" ? t("designGallery.linkTask") : step === "delete" ? t("designGallery.deleteTitle") : design.title;
  const projectName = poolNameOf(design) || t("designGallery.unassigned");
  const taskTitle = design.noteTitle ?? (design.noteId ? t("designGallery.linkedTask") : "");

  return <Modal title={titleText} open onOpenChange={value => { if (!value && !busy) onClose(); }}>
    <Modal.Content scrollable={false} contentContainerStyle={{ padding: space.sm, gap: space.xs }}>
      {error ? <View style={{ paddingHorizontal: space.sm, paddingBottom: space.xs }}><Banner theme={theme} tone="danger" message={error} onDismiss={() => setError(null)} /></View> : null}
      {step === "menu" ? <>
        <View style={{ paddingHorizontal: space.md, paddingBottom: space.sm }}>
          <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>
            {t("designGallery.menuSubtitle", { project: projectName, task: taskTitle || t("designGallery.noTaskHint") })}
          </Text>
        </View>
        {row("open", t("designGallery.openCanvas"), "Maximize2", () => { onClose(); onOpenCanvas(design); })}
        {row("rename", t("designGallery.rename"), "Pencil", () => { setError(null); setTitle(design.title); setStep("rename"); })}
        {row("project", t("designGallery.changeProject"), "FolderInput", () => { setError(null); setStep("project"); }, { trailing: projectName })}
        {row("task", t("designGallery.linkTask"), "Link", () => { setError(null); setStep("task"); }, { trailing: taskTitle || t("designGallery.noTaskHint") })}
        {row("export", t("designGallery.exportShare"), "Share2", () => { onClose(); onExport(design); })}
        <View style={{ height: hairline, backgroundColor: colors.border, marginVertical: space.xs }} />
        {row("delete", t("designGallery.deleteDesign"), "Trash2", () => { setError(null); setStep("delete"); }, { tone: "danger" })}
      </> : null}
      {step === "rename" ? <View style={{ paddingHorizontal: space.md, paddingBottom: space.sm, gap: space.md }}>
        <TextField theme={theme} label={t("designGallery.renameTitle")} value={title} onChangeText={setTitle} placeholder={t("designGallery.renamePlaceholder")} autoFocus />
        <View style={{ flexDirection: "row", gap: space.sm }}>
          <Button theme={theme} label={t("designLibrary.cancel")} grow disabled={busy} onPress={() => setStep("menu")} />
          <Button theme={theme} label={t("designLibrary.save")} grow variant="primary" busy={busy} disabled={busy || !title.trim()} onPress={saveRename} />
        </View>
      </View> : null}
      {step === "project" ? <ScrollView style={{ maxHeight: 360 }} contentContainerStyle={{ paddingHorizontal: space.md, paddingBottom: space.sm, gap: space.xs }}>
        {option("pool:none", t("designGallery.unassigned"), design.poolId === null || design.poolId === undefined, () => void runMeta({ poolId: null }, "designGallery.metaUpdated"))}
        {pools.map(pool => option(`pool:${pool.id}`, pool.name, design.poolId === pool.id, () => void runMeta({ poolId: pool.id }, "designGallery.metaUpdated")))}
      </ScrollView> : null}
      {step === "task" ? <ScrollView style={{ maxHeight: 360 }} contentContainerStyle={{ paddingHorizontal: space.md, paddingBottom: space.sm, gap: space.xs }}>
        {option("task:none", t("designGallery.noTask"), !design.noteId, () => void runMeta({ noteId: null, ...(design.poolId ? { poolId: design.poolId } : {}) }, "designGallery.metaUpdated"))}
        {sortTasks.map(task => option(`task:${task.id}`, task.title, design.noteId === task.id, () => void runMeta({ noteId: task.id }, "designGallery.metaUpdated")))}
      </ScrollView> : null}
      {step === "delete" ? <View style={{ paddingHorizontal: space.md, paddingBottom: space.sm, gap: space.md }}>
        <Banner theme={theme} tone="danger" message={t("designGallery.deleteMessage", { title: design.title })} />
        <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 18 }}>{t("designGallery.deleteHint")}</Text>
        <View style={{ flexDirection: "row", gap: space.sm }}>
          <Button theme={theme} label={t("designLibrary.cancel")} grow disabled={busy} onPress={() => setStep("menu")} />
          <Button theme={theme} label={t("designGallery.deleteConfirm")} icon="Trash2" tone="danger" grow busy={busy} disabled={busy} onPress={() => void removeDesign()} />
        </View>
      </View> : null}
    </Modal.Content>
  </Modal>;
}

export function NewDesignDialog({ theme, open, defaultPoolId, pools, tasks, openAgent, onClose }: {
  theme: PluginTheme;
  open: boolean;
  defaultPoolId: string | null;
  pools: readonly Pool[];
  tasks: readonly BoardItem[];
  openAgent?(agentId: string): void;
  onClose(): void;
}) {
  const { colors } = theme;
  const toast = useToast();
  const queryClient = useQueryClient();
  const startDesign = useRpc(designLibraryStartDesignRpc);
  const optionsRpc = useRpc(launchOptionsRpc);
  const [brief, setBrief] = useState("");
  const [poolId, setPoolId] = useState<string | null>(defaultPoolId);
  const [noteId, setNoteId] = useState<string | null>(null);
  const [profileId, setProfileId] = useState<string | null>(null);
  const [agentOpen, setAgentOpen] = useState(false);
  const [taskPickerOpen, setTaskPickerOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const { width } = useWindowDimensions();
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!open) return;
    setBrief(""); setPoolId(defaultPoolId); setNoteId(null); setProfileId(null); setAgentOpen(false); setTaskPickerOpen(false); setBusy(false); setError(null);
  }, [open, defaultPoolId]);
  useEffect(() => {
    if (!open || Platform?.OS !== "web" || typeof window === "undefined") return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || busy) return;
      event.preventDefault();
      onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, busy, onClose]);
  const repoId = useMemo(() => {
    const selected = poolId ? pools.find(pool => pool.id === poolId) : undefined;
    return selected?.repoIds?.[0] ?? pools.find(pool => pool.repoIds?.length)?.repoIds?.[0] ?? "";
  }, [poolId, pools]);
  const options = useQuery({
    queryKey: ["project-notes", "launch-options", "design-gallery", repoId],
    enabled: open,
    retry: false,
    staleTime: 5 * 60_000,
    refetchOnWindowFocus: false,
    queryFn: () => optionsRpc(repoId ? { projectId: repoId } : {}),
  });
  const agents = options.data?.agents ?? [];
  const sortTasks = [...tasks].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const selectedTask = noteId ? sortTasks.find(task => task.id === noteId) ?? null : null;
  const selectedAgent = agents.find(agent => agent.id === profileId);
  const submit = async () => {
    if (!brief.trim() || busy) return;
    setBusy(true); setError(null);
    try {
      const result = await startDesign({ brief: brief.trim(), poolId, noteId, profileId });
      await queryClient.invalidateQueries({ queryKey: ["project-notes", "design-library", "list"] });
      toast.show(t("designGallery.startedToast"), { variant: "success" });
      onClose();
      if (result.agentId) openAgent?.(result.agentId);
    } catch (failure) {
      setError(errorMessage(failure, t("designGallery.startFailed")));
    } finally { setBusy(false); }
  };
  const chip = (key: string, label: string, selected: boolean, onPress: () => void) => <Pressable key={key} accessibilityRole="button" accessibilityLabel={label}
    accessibilityState={{ selected }} onPress={onPress}
    style={{ minHeight: 36, paddingHorizontal: space.md, justifyContent: "center", borderRadius: radius.full, borderWidth: hairline,
      borderColor: selected ? colors.accent : colors.border, backgroundColor: selected ? toneColor(theme, "accent", "soft") : colors.surface1 }}>
    <Text style={{ color: selected ? colors.foreground : colors.foregroundMuted, fontSize: fontSize.small, fontWeight: selected ? "600" : "400" }}>{label}</Text>
  </Pressable>;
  const narrow = width > 0 && width < 600;
  // Phones dock near the top so the virtual keyboard never covers the brief; wide web windows center the dialog.
  const phoneDock = narrow || Platform?.OS !== "web";
  const dialogButton = (key: string, label: string, primary: boolean, disabled: boolean, onPress: () => void) => <Pressable key={key}
    accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ disabled, busy }} disabled={disabled} onPress={onPress}
    style={({ pressed }) => ({ flex: 1, minHeight: 44, alignItems: "center", justifyContent: "center", paddingHorizontal: space.md, borderRadius: radius.md,
      borderWidth: primary ? 0 : hairline, borderColor: colors.border, backgroundColor: primary ? colors.accent : colors.surface2,
      opacity: disabled ? 0.45 : pressed ? 0.8 : 1 })}>
    <Text numberOfLines={1} style={{ color: primary ? colors.accentForeground : colors.foreground, fontSize: fontSize.body, fontWeight: primary ? "600" : "400" }}>{label}</Text>
  </Pressable>;
  if (!open) return null;
  const rootStyle = Platform?.OS === "web"
    ? { position: "fixed" as never, top: 0, right: 0, bottom: 0, left: 0, zIndex: 70 }
    : { position: "absolute" as const, top: 0, right: 0, bottom: 0, left: 0, zIndex: 70 };
  return <View style={rootStyle}>
    <Pressable accessibilityRole="button" accessibilityLabel={t("designLibrary.close")} onPress={() => { if (!busy) onClose(); }}
      style={{ position: "absolute", top: 0, right: 0, bottom: 0, left: 0, backgroundColor: "rgba(0,0,0,0.42)" }} />
    <SafeAreaView style={[overlay.through, { flex: 1 }]}>
      <KeyboardAvoidingView behavior={Platform.OS === "ios" ? "padding" : undefined}
        style={[overlay.through, { flex: 1, alignItems: "center", paddingHorizontal: phoneDock ? space.md : space.xl,
          ...(phoneDock ? { justifyContent: "flex-start", paddingTop: 48 } : { justifyContent: "center", paddingTop: 0, paddingBottom: space.xl }) }]}>
        <View {...({ role: "dialog", "aria-label": t("designGallery.newDesignTitle") } as object)}
          style={{ width: "100%", maxWidth: 560, maxHeight: "92%", borderRadius: 16, borderWidth: hairline, borderColor: colors.border,
            backgroundColor: colors.surface0, overflow: "hidden", boxShadow: "0px 12px 32px rgba(15, 23, 42, 0.22)" } as object}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, paddingHorizontal: space.lg, paddingVertical: space.sm, borderBottomWidth: hairline, borderBottomColor: colors.border }}>
            <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.title, fontWeight: "700" }}>{t("designGallery.newDesignTitle")}</Text>
            <IconButton theme={theme} icon="X" label={t("designLibrary.close")} disabled={busy} onPress={onClose} />
          </View>
          <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ padding: space.lg, gap: space.md, paddingBottom: space.xl }}>
            {error ? <Banner theme={theme} tone="danger" message={error} /> : null}
            <TextField theme={theme} label={t("designGallery.briefLabel")} value={brief} onChangeText={setBrief} placeholder={t("designGallery.briefPlaceholder")} multiline minHeight={96} autoFocus />
            <View style={{ gap: space.xs }}>
              <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "500" }}>{t("designGallery.projectLabel")}</Text>
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs }}>
                {chip("pool:none", t("designGallery.unassigned"), poolId === null, () => setPoolId(null))}
                {pools.map(pool => chip(`pool:${pool.id}`, pool.name, poolId === pool.id, () => setPoolId(pool.id)))}
              </View>
            </View>
            <View style={{ gap: space.xs }}>
              <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "500" }}>{t("designGallery.taskLabel")}</Text>
              <Pressable accessibilityRole="button" accessibilityLabel={t("designGallery.taskPickerLabel")} onPress={() => setTaskPickerOpen(value => !value)}
                style={{ flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: 38, paddingHorizontal: space.md, borderRadius: radius.md,
                  borderWidth: hairline, borderColor: colors.border, backgroundColor: colors.surface2 }}>
                <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.small }}>{selectedTask?.title ?? t("designGallery.noTaskHint")}</Text>
                <Icon name={taskPickerOpen ? "ChevronUp" : "ChevronDown"} size={14} color={colors.foregroundMuted} />
              </Pressable>
              {taskPickerOpen ? <ScrollView nestedScrollEnabled style={{ maxHeight: 180 }} contentContainerStyle={{ gap: space.xs }}>
                {[{ id: null as string | null, title: t("designGallery.noTaskHint") }, ...sortTasks.map(task => ({ id: task.id, title: task.title }))].map(item =>
                  <Pressable key={item.id ?? "none"} accessibilityRole="button" accessibilityLabel={item.title} onPress={() => { setNoteId(item.id); setTaskPickerOpen(false); }}
                    style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: 38, paddingHorizontal: space.md, borderRadius: radius.md,
                      borderWidth: hairline, borderColor: noteId === item.id ? colors.accent : colors.border, backgroundColor: noteId === item.id ? toneColor(theme, "accent", "soft") : pressed ? colors.surface2 : colors.surface1 })}>
                    <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.small }}>{item.title}</Text>
                    {noteId === item.id ? <Icon name="Check" size={14} color={toneColor(theme, "accent", "mark")} /> : null}
                  </Pressable>)}
              </ScrollView> : null}
            </View>
            <View style={{ gap: space.xs }}>
              <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "500" }}>{t("designGallery.agentLabel")}</Text>
              <Pressable accessibilityRole="button" accessibilityLabel={t("designGallery.agentLabel")} aria-expanded={agentOpen} onPress={() => setAgentOpen(value => !value)}
                style={{ flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: 38, paddingHorizontal: space.md, borderRadius: radius.md,
                  borderWidth: hairline, borderColor: agentOpen ? colors.accent : colors.border, backgroundColor: agentOpen ? toneColor(theme, "accent", "soft") : colors.surface2 }}>
                <Icon name="Bot" size={15} color={colors.foregroundMuted} />
                <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.small, fontWeight: "500" }}>{selectedAgent?.name || t("designGallery.agentDefault")}</Text>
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
        </View>
      </KeyboardAvoidingView>
    </SafeAreaView>
  </View>;
}

function resolveDesign(focus: DesignFocusRequest, designs: readonly DesignLibraryEntryView[]): DesignLibraryEntryView | null {
  if (focus.design) {
    return designs.find(design => design.key === focus.design!.key && design.slug === focus.design!.slug) ?? focus.design;
  }
  const real = designs.filter(design => design.kind !== "report" && design.key !== "reports");
  if (focus.noteId) {
    const owned = real
      .filter(design => design.noteId === focus.noteId || design.key === focus.noteId || design.key === `note-${focus.noteId}`)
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
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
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
    return <View style={{ position: Platform?.OS === "web" ? "fixed" as never : "absolute" as const, top: 0, right: 0, bottom: 0, left: 0, zIndex: 100, backgroundColor: colors.surface0 }}>
      <SafeAreaView style={{ flex: 1, backgroundColor: colors.surface0 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs, paddingHorizontal: space.xs, paddingVertical: 2, borderBottomWidth: hairline, borderBottomColor: colors.border }}>
          <IconButton theme={theme} icon="ChevronLeft" size="sm" label={t("board.backToNotes")} onPress={onClose} />
        </View>
        <View style={{ flex: 1, justifyContent: "center" }}>{empty}</View>
      </SafeAreaView>
    </View>;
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
  const canvas = <DesignCanvasView theme={theme} entry={design} compact={desktop ? false : narrow} openAgent={openAgent}
    initialReportId={focus.reportId ?? null} initialArtboardId={focus.artboardId ?? null}
    onClose={onClose} {...(desktop ? { onEscape: onClose } : {})}
    {...(design.kind === "report" ? {} : { onRenameDesign: () => { setError(null); setRenameTarget({ design, title: design.title }); } })} />;
  const rename = <DesignRenameModal theme={theme} target={renameTarget} error={error} busy={busy}
    onClose={() => setRenameTarget(null)}
    onTitleChange={title => setRenameTarget(current => current ? { ...current, title } : current)}
    onSave={() => void saveRename()} />;
  if (desktop) {
    return <DesktopDesignModalShell theme={theme} title={design.title} onClose={onClose} disabled={renameTarget !== null}>
      <View style={{ flex: 1, minHeight: 0, minWidth: 0 }}>{canvas}</View>
      {rename}
    </DesktopDesignModalShell>;
  }
  return <View style={{ position: Platform?.OS === "web" ? "fixed" as never : "absolute" as const, top: 0, right: 0, bottom: 0, left: 0, zIndex: 100, backgroundColor: colors.surface0 }}>
    <SafeAreaView style={{ flex: 1, backgroundColor: colors.surface0 }}>
      <View style={{ flex: 1, minHeight: 0, minWidth: 0 }}>{canvas}</View>
    </SafeAreaView>
    {rename}
  </View>;
}
