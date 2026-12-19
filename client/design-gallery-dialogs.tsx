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
import { DesignCanvasView } from "./design-canvas-view";
import type { DesignFocusRequest } from "./board-controller";

type Tone = "success" | "warning" | "info";
const overlay = StyleSheet.create({ through: { pointerEvents: "box-none" } });

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

export function DesignStorageModal({ theme, open, onClose }: { theme: PluginTheme; open: boolean; onClose(): void }) {
  const colors = theme.colors;
  const sideRows: Array<[string, string]> = [
    [t("designLibrary.storageRepo"), t("designLibrary.repoPath")],
    [t("designLibrary.storageRule"), t("designLibrary.storageRuleValue")],
    [t("designLibrary.storageSave"), t("designLibrary.storageSaveValue")],
    [t("designLibrary.storageArchive"), t("designLibrary.storageArchiveValue")],
    [t("designLibrary.storageDelete"), t("designLibrary.storageDeleteValue")],
    [t("designLibrary.storageClean"), t("designLibrary.storageCleanValue")],
  ];
  const sideNotes: Array<{ title: string; body: string; tone?: "warning" }> = [
    { title: t("designLibrary.noteGitTitle"), body: t("designLibrary.noteGitBody") },
    { title: t("designLibrary.noteBoundaryTitle"), body: t("designLibrary.noteBoundaryBody"), tone: "warning" },
    { title: t("designLibrary.noteCleanTitle"), body: t("designLibrary.noteCleanBody") },
    { title: t("designLibrary.noteCanvasTitle"), body: t("designLibrary.noteCanvasBody") },
  ];
  return <Modal title={t("designLibrary.storageTitle")} open={open} onOpenChange={value => { if (!value) onClose(); }}>
    <Modal.Content scrollable contentContainerStyle={{ padding: space.lg, gap: space.md }}>
      <View style={{ gap: space.xs }}>
        {sideRows.map(([label, value]) => <View key={label} style={{ flexDirection: "row", justifyContent: "space-between", gap: space.sm, paddingVertical: 5, borderBottomWidth: hairline, borderBottomColor: colors.border }}>
          <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{label}</Text>
          <Text style={{ flexShrink: 1, textAlign: "right", color: colors.foreground, fontSize: fontSize.meta }}>{value}</Text>
        </View>)}
      </View>
      {sideNotes.map(note => <View key={note.title} style={{ borderWidth: hairline, borderColor: note.tone ? toneColor(theme, note.tone, "line") : colors.border,
        backgroundColor: note.tone ? toneColor(theme, note.tone, "soft") : colors.surface2, borderRadius: radius.md, padding: space.sm, gap: space.xxs }}>
        <Text style={{ color: note.tone ? toneColor(theme, note.tone, "mark") : colors.foreground, fontSize: fontSize.meta, fontWeight: "600" }}>{note.title}</Text>
        <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 17 }}>{note.body}</Text>
      </View>)}
      <View style={{ flexDirection: "row", justifyContent: "flex-end" }}>
        <Button theme={theme} label={t("designLibrary.close")} size="sm" onPress={onClose} />
      </View>
    </Modal.Content>
  </Modal>;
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
    {selected ? <Icon name="Check" size={14} color={colors.accent} /> : null}
  </Pressable>;
  const titleText = step === "rename" ? t("designGallery.renameTitle") : step === "project" ? t("designGallery.changeProject")
    : step === "task" ? t("designGallery.linkTask") : step === "delete" ? t("designGallery.deleteTitle") : design.title;
  const projectName = poolNameOf(design) || t("designGallery.unassigned");
  const taskTitle = design.noteTitle ?? (design.noteId ? t("designGallery.linkedTask") : "");

  return <Modal title={titleText} open onOpenChange={value => { if (!value && !busy) onClose(); }}>
    <Modal.Content scrollable={false} contentContainerStyle={{ padding: space.sm, gap: space.xs }}>
      {error ? <View style={{ paddingHorizontal: space.sm, paddingBottom: space.xs }}><Banner theme={theme} tone="danger" message={error} onDismiss={() => setError(null)} /></View> : null}
      {step === "menu" ? <>
        <View style={{ paddingHorizontal: space.md, paddingBottom: space.sm, gap: 2 }}>
          <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: fontSize.body, fontWeight: "600" }}>{design.title}</Text>
          <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>
            {t("designGallery.menuSubtitle", { project: projectName, task: taskTitle || t("designGallery.noTaskHint") })}
          </Text>
        </View>
        {row("open", t("designGallery.openCanvas"), "Maximize2", () => { onClose(); onOpenCanvas(design); })}
        {row("rename", t("designGallery.rename"), "Pencil", () => { setError(null); setTitle(design.title); setStep("rename"); }, { trailing: design.title })}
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
  const [taskPickerOpen, setTaskPickerOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!open) return;
    setBrief(""); setPoolId(defaultPoolId); setNoteId(null); setProfileId(null); setTaskPickerOpen(false); setBusy(false); setError(null);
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
    style={{ minHeight: 34, paddingHorizontal: space.md, justifyContent: "center", borderRadius: radius.full, borderWidth: hairline,
      borderColor: selected ? colors.accent : colors.border, backgroundColor: selected ? toneColor(theme, "accent", "soft") : colors.surface1 }}>
    <Text style={{ color: selected ? colors.foreground : colors.foregroundMuted, fontSize: fontSize.small, fontWeight: selected ? "600" : "400" }}>{label}</Text>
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
        style={[overlay.through, { flex: 1, alignItems: "center", paddingHorizontal: space.md, paddingTop: space.sm }]}>
        <View {...({ role: "dialog", "aria-label": t("designGallery.newDesignTitle") } as object)}
          style={{ width: "100%", maxWidth: 560, maxHeight: "92%", borderRadius: radius.lg, borderWidth: hairline, borderColor: colors.border,
            backgroundColor: colors.surface0, overflow: "hidden" }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, paddingHorizontal: space.lg, paddingVertical: space.sm, borderBottomWidth: hairline, borderBottomColor: colors.border }}>
            <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.title, fontWeight: "700" }}>{t("designGallery.newDesignTitle")}</Text>
            <IconButton theme={theme} icon="X" label={t("designLibrary.close")} disabled={busy} onPress={onClose} />
          </View>
          <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ padding: space.lg, gap: space.md, paddingBottom: space.xl }}>
            {error ? <Banner theme={theme} tone="danger" message={error} /> : null}
            <TextField theme={theme} label={t("designGallery.briefLabel")} value={brief} onChangeText={setBrief} placeholder={t("designGallery.briefPlaceholder")} multiline minHeight={96} autoFocus />
            <View style={{ gap: space.xs }}>
              <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "500" }}>{t("designGallery.projectLabel")}</Text>
              <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ flexDirection: "row", gap: space.xs }}>
                {chip("pool:none", t("designGallery.unassigned"), poolId === null, () => setPoolId(null))}
                {pools.map(pool => chip(`pool:${pool.id}`, pool.name, poolId === pool.id, () => setPoolId(pool.id)))}
              </ScrollView>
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
                    {noteId === item.id ? <Icon name="Check" size={14} color={colors.accent} /> : null}
                  </Pressable>)}
              </ScrollView> : null}
            </View>
            <View style={{ gap: space.xs }}>
              <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "500" }}>{t("designGallery.agentLabel")}</Text>
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs }}>
                {chip("agent:default", t("designGallery.agentDefault"), profileId === null, () => setProfileId(null))}
                {agents.map(agent => chip(`agent:${agent.id}`, agent.name, profileId === agent.id, () => setProfileId(agent.id)))}
              </View>
            </View>
            <View style={{ flexDirection: "row", gap: space.sm }}>
              <Button theme={theme} label={t("designGallery.newDesignCancel")} grow disabled={busy} onPress={onClose} />
              <Button theme={theme} label={t("designGallery.newDesignSubmit")} grow variant="primary" busy={busy} disabled={busy || !brief.trim()} onPress={() => void submit()} />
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
  const [storageOpen, setStorageOpen] = useState(false);
  const [renameTarget, setRenameTarget] = useState<{ design: DesignLibraryEntryView; title: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const design = focus ? resolveDesign(focus, designs) : null;
  useEffect(() => {
    if (!focus) { setStorageOpen(false); setRenameTarget(null); setError(null); }
  }, [focus]);
  if (!focus) return null;
  const rootStyle = Platform?.OS === "web"
    ? { position: "fixed" as never, top: 0, right: 0, bottom: 0, left: 0, zIndex: 100, backgroundColor: colors.surface0 }
    : { position: "absolute" as const, top: 0, right: 0, bottom: 0, left: 0, zIndex: 100, backgroundColor: colors.surface0 };
  if (!design) {
    return <View style={rootStyle}>
      <SafeAreaView style={{ flex: 1, backgroundColor: colors.surface0 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs, paddingHorizontal: space.xs, paddingVertical: 2, borderBottomWidth: hairline, borderBottomColor: colors.border }}>
          <IconButton theme={theme} icon="ChevronLeft" size="sm" label={t("board.backToNotes")} onPress={onClose} />
        </View>
        <View style={{ flex: 1, justifyContent: "center" }}>
          {pending ? <Text style={{ textAlign: "center", color: colors.foregroundMuted, fontSize: fontSize.small }}>{t("designGallery.loading")}</Text>
            : <EmptyState theme={theme} icon="LayoutGrid" tone="neutral" title={t("designs.noLaunch")}
              action={{ label: t("board.backToNotes"), icon: "ChevronLeft", onPress: onClose }} />}
        </View>
      </SafeAreaView>
    </View>;
  }
  const narrow = compact ?? (width > 0 && width < 900);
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
  return <View style={rootStyle}>
    <SafeAreaView style={{ flex: 1, backgroundColor: colors.surface0 }}>
      <View style={{ flex: 1, minHeight: 0, minWidth: 0 }}>
        <DesignCanvasView theme={theme} entry={design} compact={narrow} openAgent={openAgent}
          initialReportId={focus.reportId ?? null} initialArtboardId={focus.artboardId ?? null}
          onClose={onClose}
          {...(design.kind === "report" ? {} : { onRenameDesign: () => { setError(null); setRenameTarget({ design, title: design.title }); } })}
          onOpenStorage={() => setStorageOpen(true)} />
      </View>
    </SafeAreaView>
    <DesignStorageModal theme={theme} open={storageOpen} onClose={() => setStorageOpen(false)} />
    <DesignRenameModal theme={theme} target={renameTarget} error={error} busy={busy}
      onClose={() => setRenameTarget(null)}
      onTitleChange={title => setRenameTarget(current => current ? { ...current, title } : current)}
      onSave={() => void saveRename()} />
  </View>;
}
