import { t } from "../shared/text";
import { currentLanguage } from "../shared/i18n";
import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc, type PluginScreenProps } from "@getpaseo/plugin/client";
import { Icon, Modal, copyText, useToast } from "@getpaseo/plugin/client/react-native";
import { QueryClient, QueryClientProvider, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { Platform, Pressable, Text, View, useWindowDimensions } from "react-native";
import { designLibraryArtboardRpc, designLibraryCleanRpc, designLibraryCreateRpc, designLibraryFolderRpc, designLibraryListRpc, designLibraryRenameRpc, reportExportRpc, reportListRpc, reportStopRpc } from "../shared/report-rpc";
import type { AttachedReportSummary, DesignArtboardRef, DesignLibraryEntryView, ExportRecord, ReportExportScopeInput } from "../shared/report";
import { readTaxonomyRpc } from "../shared/taxonomy";
import { Banner, Button, EmptyState, IconButton, SearchField, Skeleton, TextField, fontSize, hairline, radius, relativeTime, space, toneColor } from "./kit";
import { DesignCanvasView } from "./design-canvas-view";

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

function commentCountOf(design: DesignLibraryEntryView): number {
  return design.commentCount ?? design.comments?.length ?? 0;
}

function designId(design: DesignLibraryEntryView): string {
  return `${design.key}/${design.slug}`;
}

/** The first artboard rendered read-only inside a sandboxed iframe, scaled down to a card thumbnail. */
function DesignThumb({ theme, design }: { theme: PluginTheme; design: DesignLibraryEntryView }) {
  const { colors } = theme;
  const loadArtboard = useRpc(designLibraryArtboardRpc);
  const first: DesignArtboardRef | null = design.artboardRefs[0] ?? null;
  const query = useQuery({
    queryKey: ["project-notes", "design-library", "artboard", design.key, design.slug, "thumb", first?.file],
    enabled: Platform?.OS === "web" && first !== null,
    retry: false,
    staleTime: 5 * 60_000,
    refetchOnWindowFocus: false,
    queryFn: () => loadArtboard({ key: design.key, slug: design.slug, file: first!.file }),
  });
  const html = query.data?.html ?? null;
  const width = query.data?.width ?? first?.width ?? 1440;
  if (Platform?.OS === "web" && html !== null) {
    return <View style={{ aspectRatio: 16 / 10, overflow: "hidden", backgroundColor: colors.surface2, pointerEvents: "none" } as never}>
      <div style={{ width: "100%", height: "100%", overflow: "hidden", position: "relative" }}>
        <iframe
          title={t("designLibrary.thumbIframe", { title: design.title })}
          sandbox="allow-scripts"
          srcDoc={html}
          style={{ border: 0, width, height: 900, transform: "scale(0.24)", transformOrigin: "top left", pointerEvents: "none", background: "#fff" }}
          tabIndex={-1}
          aria-hidden="true"
        />
      </div>
    </View>;
  }
  return <View style={{ aspectRatio: 16 / 10, backgroundColor: colors.surface2, padding: space.md, gap: 7 }}>
    <View style={{ height: 10, width: "60%", borderRadius: 5, backgroundColor: colors.border }} />
    <View style={{ height: 10, width: "40%", borderRadius: 5, backgroundColor: colors.border }} />
    <View style={{ flexDirection: "row", gap: 6, marginTop: 2 }}>
      {[0, 1, 2].map(index => <View key={index} style={{ flex: 1, height: 40, borderRadius: 6, borderWidth: hairline, borderColor: index === 0 ? colors.accent : colors.border, backgroundColor: index === 0 ? toneColor(theme, "accent", "soft") : colors.surface1 }} />)}
    </View>
  </View>;
}

/** Standalone screen for the sidebar 「设计稿」 entry: full-screen library with its own query cache. */
export function DesignsScreen(props: PluginScreenProps) {
  const [client] = useState(() => new QueryClient());
  useEffect(() => () => { client.clear(); }, [client]);
  const { theme, navigation, host, openScreen } = props;
  if (!theme) return null;
  const openAgent = navigation?.openAgent ? (agentId: string) => navigation.openAgent({ agentId, serverId: host.id }) : undefined;
  return <QueryClientProvider client={client}>
    <DesignsPanel theme={theme} open screen openAgent={openAgent} onClose={() => openScreen({ screenId: "notes" })} />
  </QueryClientProvider>;
}

/**
 * 设计稿 home: browse design snapshots (including archived tasks) like the design-canvas home feed.
 * Clicking a card opens the design whiteboard; export, clean, comments and storage notes stay available.
 */
export function DesignsPanel({ theme, open, onClose, focusNoteId = null, initialReportId = null, initialArtboardId = null, direct = false, screen = false, openAgent }: {
  theme: PluginTheme;
  open: boolean;
  onClose(): void;
  /** Standalone screen layout: fills its host instead of overlaying the board panel. */
  screen?: boolean;
  /** Opens the design itself in a large overlay straight from a task card, without stopping at folders or lists. */
  direct?: boolean;
  /** A task whose design should open straight away (e.g. 「打开设计稿」 from a task card or detail). */
  focusNoteId?: string | null;
  /** An attached report to open inside the focused design (from a task detail's report row). */
  initialReportId?: string | null;
  /** An artboard to open directly inside the focused design (from a task detail's stage pill). */
  initialArtboardId?: string | null;
  /** Opens the chat of an agent started from the embedded canvas. */
  openAgent?(agentId: string): void;
}) {
  const { colors } = theme;
  const toast = useToast();
  const queryClient = useQueryClient();
  const loadDesigns = useRpc(designLibraryListRpc);
  const cleanDesign = useRpc(designLibraryCleanRpc);
  const updateFolder = useRpc(designLibraryFolderRpc);
  const renameDesignTitle = useRpc(designLibraryRenameRpc);
  const createDesign = useRpc(designLibraryCreateRpc);
  const exportReport = useRpc(reportExportRpc);
  const listReports = useRpc(reportListRpc);
  const stopReport = useRpc(reportStopRpc);
  const loadTaxonomy = useRpc(readTaxonomyRpc);
  const { width } = useWindowDimensions();
  const [search, setSearch] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [exported, setExported] = useState<{ key: string; slug: string; url: string } | null>(null);
  const [pendingClean, setPendingClean] = useState<DesignLibraryEntryView | null>(null);
  const [commentsDesign, setCommentsDesign] = useState<DesignLibraryEntryView | null>(null);
  const [storageOpen, setStorageOpen] = useState(false);
  const [selected, setSelected] = useState<DesignLibraryEntryView | null>(null);
  const [folder, setFolder] = useState<string | null>(null);
  const [emptyFoldersOpen, setEmptyFoldersOpen] = useState(false);
  const [tab, setTab] = useState<"designs" | "reports">("designs");
  const [reportFilter, setReportFilter] = useState<"all" | "research" | "review" | "verify">("all");
  const [selectedReportId, setSelectedReportId] = useState<string | null>(null);
  const [selectedArtboardId, setSelectedArtboardId] = useState<string | null>(null);
  const [exportBusy, setExportBusy] = useState<string | null>(null);
  const [folderEdit, setFolderEdit] = useState<{ key: string; title: string; note: string } | null>(null);
  const [renameTarget, setRenameTarget] = useState<{ design: DesignLibraryEntryView; title: string } | null>(null);
  const [createTarget, setCreateTarget] = useState<{ folderKey: string; title: string } | null>(null);
  const [newFolder, setNewFolder] = useState<{ title: string; note: string } | null>(null);
  const query = useQuery({
    queryKey: ["project-notes", "design-library", "list"],
    enabled: open,
    retry: false,
    staleTime: 15_000,
    refetchOnWindowFocus: false,
    queryFn: () => loadDesigns({}),
  });
  const exportsQuery = useQuery({
    queryKey: ["project-notes", "report", "exports"],
    enabled: open && tab === "reports",
    retry: false,
    staleTime: 10_000,
    refetchOnWindowFocus: false,
    queryFn: () => listReports({}),
  });
  const taxonomy = useQuery({
    queryKey: ["project-notes", "taxonomy"],
    enabled: open,
    retry: false,
    staleTime: 60_000,
    refetchOnWindowFocus: false,
    queryFn: () => loadTaxonomy({}),
  });
  const allDesigns = query.data?.designs ?? [];
  const designs = useMemo(() => allDesigns.filter(design => design.kind !== "report" && design.key !== "reports"), [allDesigns]);
  const legacyReports = useMemo(() => allDesigns.filter(design => design.kind === "report" || design.key === "reports"), [allDesigns]);
  const attachedReports = query.data?.attachedReports ?? [];
  const folderEntries = (query.data?.folders ?? []).filter(entry => entry.key !== "reports");
  const poolName = useMemo(() => new Map((taxonomy.data?.pools ?? []).map(pool => [pool.id, pool.name])), [taxonomy.data]);
  const archivedCount = useMemo(() => designs.filter(design => design.archived).length, [designs]);
  const needle = search.trim().toLowerCase();
  // The design opens in place: the canvas renderer is part of this plugin, no other plugin is involved.
  const openDesign = (design: DesignLibraryEntryView, reportId: string | null = null, artboardId: string | null = null) => {
    setSelected(design);
    setSelectedReportId(reportId);
    setSelectedArtboardId(artboardId);
  };
  const folders = useMemo(() => {
    const grouped = new Map<string, { key: string; title: string; note: string; designs: DesignLibraryEntryView[]; updatedAt: string }>();
    for (const entry of folderEntries) {
      grouped.set(entry.key, { key: entry.key, title: entry.title ?? entry.key, note: entry.note ?? "", designs: [], updatedAt: entry.updatedAt ?? "" });
    }
    for (const design of designs) {
      const key = design.folderKey ?? design.key;
      const current = grouped.get(key);
      const at = design.updatedAt ?? design.createdAt;
      if (current) {
        current.designs.push(design);
        if (!current.note && design.folderNote) current.note = design.folderNote;
        if (at > current.updatedAt) { current.updatedAt = at; if (!current.title || current.title === key) current.title = design.folderTitle ?? current.title; }
      } else {
        grouped.set(key, { key, title: design.folderTitle ?? design.title, note: design.folderNote ?? "", designs: [design], updatedAt: at });
      }
    }
    return [...grouped.values()].map(item => ({ ...item, designs: item.designs.sort((a, b) => (b.updatedAt ?? b.createdAt).localeCompare(a.updatedAt ?? a.createdAt)) }))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }, [designs, folderEntries]);
  const visibleFolders = useMemo(() => folders.filter(item => {
    if (!needle) return true;
    return [item.title, ...item.designs.flatMap(design => [design.title, design.noteTitle ?? "", design.slug, design.key])].join(" ").toLowerCase().includes(needle);
  }), [folders, needle]);
  const visible = useMemo(() => designs.filter(design => {
    if (folder !== null && (design.folderKey ?? design.key) !== folder) return false;
    if (!needle) return true;
    return [design.title, design.noteTitle ?? "", design.noteId ?? "", design.slug, design.key, design.description ?? ""].join(" ").toLowerCase().includes(needle);
  }).sort((a, b) => (b.updatedAt ?? b.createdAt ?? "").localeCompare(a.updatedAt ?? a.createdAt ?? "")), [designs, folder, needle]);
  const currentFolder = folder === null ? null : folders.find(item => item.key === folder) ?? null;
  const recent = useMemo(() => [...designs].sort((a, b) => (b.updatedAt ?? b.createdAt ?? "").localeCompare(a.updatedAt ?? a.createdAt ?? "")).slice(0, 5), [designs]);

  // Leaving the panel resets the view to the home.
  useEffect(() => {
    if (open) return;
    setSelected(null); setSelectedReportId(null); setSelectedArtboardId(null); setFolder(null); setEmptyFoldersOpen(false); setSearch(""); setTab("designs");
  }, [open]);
  // A task's 「打开设计稿」 jumps straight into its design when the library has one, optionally on one report or artboard.
  useEffect(() => {
    if (!open || selected !== null || !focusNoteId || allDesigns.length === 0) return;
    const match = allDesigns.find(design => design.noteId === focusNoteId || design.key === focusNoteId || design.key === `note-${focusNoteId}`);
    if (match) {
      setSelected(match);
      setSelectedReportId(initialReportId);
      setSelectedArtboardId(initialArtboardId);
    }
  }, [open, selected, focusNoteId, initialReportId, initialArtboardId, allDesigns]);
  // Direct from a task card: the large overlay fills the viewport (a 大屏弹窗) rather than the plugin panel.
  const fullScreen = direct && selected !== null;
  const refresh = () => void query.refetch();
  const syncSnapshots = async () => {
    await query.refetch();
    void queryClient.invalidateQueries({ queryKey: ["project-notes", "design-library", "list"] });
    toast.show(t("designLibrary.syncedToast"), { variant: "success" });
  };
  const runExport = async (design: DesignLibraryEntryView) => {
    if (busy) return;
    setBusy(`export:${designId(design)}`);
    setError(null);
    try {
      const result = await exportReport({ scope: { kind: "design", key: design.key, slug: design.slug } });
      setExported({ key: design.key, slug: design.slug, url: result.url });
      void queryClient.invalidateQueries({ queryKey: ["project-notes", "report", "exports"] });
      toast.show(t("designLibrary.exportedToast"), { variant: "success" });
    } catch (failure) {
      setError(errorMessage(failure, t("designLibrary.exportFailed")));
    } finally {
      setBusy(null);
    }
  };
  const saveFolder = async () => {
    if (!folderEdit || busy) return;
    if (!folderEdit.title.trim()) { setError(t("designLibrary.folderTitleRequired")); return; }
    setBusy("folder");
    setError(null);
    try {
      await updateFolder({ folderKey: folderEdit.key, title: folderEdit.title.trim(), note: folderEdit.note.trim() });
      setFolderEdit(null);
      await queryClient.invalidateQueries({ queryKey: ["project-notes", "design-library", "list"] });
      toast.show(t("designLibrary.folderSaved"), { variant: "success" });
    } catch (failure) { setError(errorMessage(failure, t("designLibrary.folderSaveFailed"))); } finally { setBusy(null); }
  };
  const saveRename = async () => {
    if (!renameTarget || busy) return;
    const title = renameTarget.title.trim();
    if (!title) { setError(t("designLibrary.nameRequired")); return; }
    setBusy("rename");
    setError(null);
    try {
      await renameDesignTitle({ key: renameTarget.design.key, slug: renameTarget.design.slug, title });
      setRenameTarget(null);
      await queryClient.invalidateQueries({ queryKey: ["project-notes", "design-library", "list"] });
      toast.show(t("designLibrary.renamed"), { variant: "success" });
    } catch (failure) { setError(errorMessage(failure, t("designLibrary.renameFailed"))); } finally { setBusy(null); }
  };
  const saveNewFolder = async () => {
    if (!newFolder || busy) return;
    const title = newFolder.title.trim();
    if (!title) { setError(t("designLibrary.nameRequired")); return; }
    setBusy("folder-create");
    setError(null);
    try {
      const key = `folder-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
      await updateFolder({ folderKey: key, title, note: newFolder.note.trim() });
      setNewFolder(null);
      await queryClient.invalidateQueries({ queryKey: ["project-notes", "design-library", "list"] });
      await query.refetch();
      setFolder(key);
      toast.show(t("designLibrary.folderCreated"), { variant: "success" });
    } catch (failure) { setError(errorMessage(failure, t("designLibrary.createFailed"))); } finally { setBusy(null); }
  };
  const saveCreate = async () => {
    if (!createTarget || busy) return;
    const title = createTarget.title.trim();
    if (!title) { setError(t("designLibrary.nameRequired")); return; }
    setBusy("create");
    setError(null);
    try {
      const created = await createDesign({ folderKey: createTarget.folderKey, title });
      setCreateTarget(null);
      await queryClient.invalidateQueries({ queryKey: ["project-notes", "design-library", "list"] });
      await query.refetch();
      const next = (await loadDesigns({})).designs.find(design => design.key === created.key && design.slug === created.slug);
      if (next) setSelected(next);
      toast.show(t("designLibrary.created"), { variant: "success" });
    } catch (failure) { setError(errorMessage(failure, t("designLibrary.createFailed"))); } finally { setBusy(null); }
  };
  const runClean = async () => {
    if (!pendingClean || busy) return;
    const design = pendingClean;
    setBusy(`clean:${designId(design)}`);
    setError(null);
    try {
      await cleanDesign({ key: design.key, slug: design.slug, confirm: true });
      setPendingClean(null);
      if (exported && exported.key === design.key && exported.slug === design.slug) setExported(null);
      await queryClient.invalidateQueries({ queryKey: ["project-notes", "design-library", "list"] });
      toast.show(t("designLibrary.cleanDone", { design: designId(design) }), { variant: "success" });
    } catch (failure) {
      setError(errorMessage(failure, t("designLibrary.cleanFailed")));
    } finally {
      setBusy(null);
    }
  };

  const statusChip = (label: string, tone: "success" | "warning" | "info") => <View style={{ borderRadius: radius.full, paddingHorizontal: 8, paddingVertical: 2,
    borderWidth: hairline, borderColor: toneColor(theme, tone, "line"), backgroundColor: toneColor(theme, tone, "soft") }}>
    <Text style={{ color: toneColor(theme, tone, "mark"), fontSize: fontSize.meta, fontWeight: "600" }}>{label}</Text>
  </View>;
  const designChip = (design: DesignLibraryEntryView) => {
    if (design.archived) return statusChip(t("designLibrary.archivedTag"), "warning");
    if (design.lifecycleState === "in_review") return statusChip(t("designLibrary.badgePending"), "warning");
    if (design.lifecycleState === "revising") return statusChip(t("designLibrary.badgeRevising", { version: design.workingVersion ?? "" }), "info");
    if (design.lifecycleState === "approved") return statusChip(t("designLibrary.badgeApproved", { version: design.activeBaseline ?? design.workingVersion ?? "" }), "success");
    if (design.lifecycleState === "drafting") return statusChip(t("designLibrary.badgeDrafting"), "info");
    return design.live ? statusChip(t("designLibrary.liveTag"), "warning") : null;
  };
  const reportKindLabel = (kind: AttachedReportSummary["kind"]) => kind === "research" ? t("designLibrary.reportKindResearch")
    : kind === "review" ? t("designLibrary.reportKindReview")
      : kind === "verify" ? t("designLibrary.reportKindVerify")
        : t("designLibrary.reportKindNote");
  const visibleAttachedReports = attachedReports.filter(report => reportFilter === "all" || report.kind === reportFilter);
  const visibleLegacyReports = reportFilter === "all" ? legacyReports : [];
  const scopeFromRecord = (record: ExportRecord): ReportExportScopeInput | null => {
    if (record.scope === "design") return record.designSlug ? { kind: "design", ...(record.designKey ? { key: record.designKey } : {}), slug: record.designSlug } : null;
    if (record.scope === "tasks") return record.itemIds?.length ? { kind: "tasks", itemIds: record.itemIds } : null;
    if (record.scope === "pool") return { kind: "pool", ...(record.poolId ? { poolId: record.poolId } : {}) };
    return { kind: "board" };
  };
  const scopeLabel = (scope: ExportRecord["scope"]) => scope === "design" ? t("reportExport.scopeDesignLabel")
    : scope === "pool" ? t("reportExport.scopePoolLabel")
      : scope === "tasks" ? t("reportExport.scopeTasksLabel")
        : t("reportExport.scopeBoardLabel");
  const copyExportLink = (record: ExportRecord) => {
    if (!record.url) return;
    void copyText(record.url);
    toast.show(t("reportExport.copied"), { variant: "success" });
  };
  const stopExport = async (record: ExportRecord) => {
    if (exportBusy) return;
    setExportBusy(`stop:${record.id}`);
    setError(null);
    try {
      const stopped = await stopReport({ id: record.id });
      queryClient.setQueryData<{ exports: ExportRecord[] }>(["project-notes", "report", "exports"], current => current
        ? { exports: current.exports.map(entry => entry.id === record.id ? { ...entry, status: stopped.status } : entry) }
        : current);
      void queryClient.invalidateQueries({ queryKey: ["project-notes", "report", "exports"] });
      toast.show(t("reportExport.stopDone"), { variant: "success" });
    } catch (failure) {
      setError(errorMessage(failure, t("reportExport.stopFailed")));
    } finally {
      setExportBusy(null);
    }
  };
  const reexportRecord = async (record: ExportRecord) => {
    if (exportBusy) return;
    const scope = scopeFromRecord(record);
    if (!scope) { setError(t("reportExport.reexportMissing")); return; }
    setExportBusy(`reexport:${record.id}`);
    setError(null);
    try {
      await exportReport({ scope, title: record.title, ...(record.include ? { include: record.include } : {}), mode: "lan" });
      void queryClient.invalidateQueries({ queryKey: ["project-notes", "report", "exports"] });
      toast.show(t("designLibrary.reexportedToast"), { variant: "success" });
    } catch (failure) {
      setError(errorMessage(failure, t("reportExport.reexportFailed")));
    } finally {
      setExportBusy(null);
    }
  };
  const narrow = width > 0 && width < 900;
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

  const folderStats = (item: (typeof folders)[number]) => ({
    artboards: item.designs.reduce((sum, design) => sum + (design.artboardRefs ?? []).length, 0),
    groups: new Set(item.designs.flatMap(design => (design.artboardRefs ?? []).map(artboard => artboard.group).filter((value): value is string => Boolean(value)))).size,
    note: item.note || item.designs.find(design => design.folderNote)?.folderNote || "",
    pendingCount: item.designs.filter(design => design.lifecycleState === "in_review" || design.lifecycleState === "revising").length,
    archivedFolders: item.designs.filter(design => design.archived).length,
  });
  const folderRow = (item: (typeof folders)[number]) => {
    const stats = folderStats(item);
    return <View key={item.key} style={{ flexDirection: "row", alignItems: "center", gap: space.xs, borderRadius: radius.md, borderWidth: hairline, borderColor: colors.border, backgroundColor: colors.surface1, paddingLeft: space.sm, paddingRight: space.xs, paddingVertical: space.xs }}>
      <Pressable accessibilityRole="button" accessibilityLabel={t("designLibrary.openFolder", { title: item.title })} onPress={() => setFolder(item.key)}
        style={({ pressed }) => ({ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: space.sm, paddingVertical: 4, opacity: pressed ? 0.8 : 1 })}>
        <Icon name="Folder" size={18} color={colors.accent} />
        <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
          <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: fontSize.small, fontWeight: "600" }}>{item.title}</Text>
          <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>
            {[t("designLibrary.folderCount", { designs: item.designs.length, artboards: stats.artboards, groups: stats.groups }), relativeTime(item.updatedAt)].join(" · ")}
          </Text>
        </View>
        <Icon name="ChevronRight" size={14} color={colors.foregroundMuted} />
      </Pressable>
      <IconButton theme={theme} icon="Pencil" label={t("designLibrary.editFolder")} size="sm" onPress={() => { setError(null); setFolderEdit({ key: item.key, title: item.title, note: stats.note }); }} />
      <IconButton theme={theme} icon="Plus" label={t("designLibrary.newDesign")} size="sm" onPress={() => { setError(null); setCreateTarget({ folderKey: item.key, title: "" }); }} />
    </View>;
  };
  const folderCard = (item: (typeof folders)[number]) => {
    const stats = folderStats(item);
    return <View key={item.key} style={{ flexGrow: 1, flexBasis: narrow ? "100%" : 280, minWidth: narrow ? "100%" : 240, maxWidth: narrow ? "100%" : 360,
        borderRadius: radius.lg, overflow: "hidden", backgroundColor: colors.surface1, borderWidth: hairline, borderColor: colors.border }}>
      <Pressable accessibilityRole="button" accessibilityLabel={t("designLibrary.openFolder", { title: item.title })}
        onPress={() => setFolder(item.key)}
        style={({ pressed, hovered }: { pressed: boolean; hovered?: boolean }) => ({ opacity: pressed ? 0.85 : 1, ...(hovered ? { borderColor: colors.accent } : {}) })}>
        <View style={{ aspectRatio: 16 / 10, backgroundColor: toneColor(theme, "accent", "soft"), alignItems: "center", justifyContent: "center", gap: 8 }}>
          <Icon name="Folder" size={40} color={colors.accent} />
          <Text numberOfLines={1} style={{ maxWidth: "80%", color: colors.foreground, fontSize: fontSize.body, fontWeight: "600" }}>{item.title}</Text>
        </View>
        <View style={{ paddingHorizontal: space.md, paddingTop: space.sm, gap: 4 }}>
          <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>
            {t("designLibrary.folderSummary", { designs: item.designs.length, pending: stats.pendingCount, archived: stats.archivedFolders })}
          </Text>
          <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>
            {t("designLibrary.folderCount", { designs: item.designs.length, artboards: stats.artboards, groups: stats.groups })}
          </Text>
          {stats.note ? <Text numberOfLines={2} style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 17 }}>{stats.note}</Text> : null}
          <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{relativeTime(item.updatedAt)}</Text>
        </View>
      </Pressable>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 4, paddingHorizontal: space.sm, paddingVertical: space.xs }}>
        <Button theme={theme} label={t("designLibrary.editFolder")} icon="Pencil" size="sm" variant="ghost" onPress={() => { setError(null); setFolderEdit({ key: item.key, title: item.title, note: stats.note }); }} />
        <Button theme={theme} label={t("designLibrary.newDesign")} icon="Plus" size="sm" variant="ghost" onPress={() => { setError(null); setCreateTarget({ folderKey: item.key, title: "" }); }} />
      </View>
    </View>;
  };
  const recentBlock = recent.length === 0 ? null : <View style={{ gap: space.sm }}>
    <Text style={{ color: colors.foreground, fontSize: fontSize.title, fontWeight: "700" }}>{t("designLibrary.recentDesigns")}</Text>
    <View style={{ gap: space.xs }}>
      {recent.map(design => {
        const artboards = (design.artboardRefs ?? []).length;
        return <Pressable key={designId(design)} accessibilityRole="button" accessibilityLabel={t("designLibrary.openWhiteboard", { title: design.title })}
          onPress={() => openDesign(design)}
          style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: 52, paddingHorizontal: space.md, paddingVertical: space.sm,
            borderRadius: radius.md, borderWidth: hairline, borderColor: colors.border, backgroundColor: pressed ? colors.surface2 : colors.surface1 })}>
          <View style={{ width: 34, height: 34, borderRadius: radius.md, alignItems: "center", justifyContent: "center", backgroundColor: toneColor(theme, "accent", "soft") }}>
            <Icon name="Palette" size={17} color={colors.accent} />
          </View>
          <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
              <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.small, fontWeight: "600" }}>{design.title}</Text>
              {designChip(design)}
            </View>
            <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>
              {[design.folderTitle ?? design.key, t("designLibrary.artboardCount", { count: artboards }), relativeTime(design.updatedAt ?? design.createdAt ?? "")].join(" · ")}
            </Text>
          </View>
          <Icon name="ChevronRight" size={14} color={colors.foregroundMuted} />
        </Pressable>;
      })}
    </View>
  </View>;
  const folderCards = query.isPending ? <Skeleton theme={theme} rows={4} /> : visibleFolders.length === 0 ? <EmptyState theme={theme} icon="Folder" tone="neutral"
    title={designs.length ? t("designLibrary.emptyFilteredTitle") : t("designLibrary.emptyTitle")}
    message={designs.length ? t("designLibrary.emptyFilteredMessage") : t("designLibrary.emptyMessage")} />
    : (() => {
      const nonEmpty = visibleFolders.filter(item => item.designs.length > 0);
      const empty = visibleFolders.filter(item => item.designs.length === 0);
      return <View style={{ gap: space.lg }}>
        {nonEmpty.length > 0 ? <View style={{ gap: space.sm }}>
          <Text style={{ color: colors.foreground, fontSize: fontSize.title, fontWeight: "700" }}>{t("designLibrary.groupByProject")}</Text>
          {narrow ? <View style={{ gap: space.xs }}>{nonEmpty.map(folderRow)}</View> : <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 22 }}>{nonEmpty.map(folderCard)}</View>}
        </View> : null}
        {empty.length > 0 ? <View style={{ gap: space.sm }}>
          <Pressable accessibilityRole="button" accessibilityLabel={t("designLibrary.emptyFolders", { count: empty.length })} onPress={() => setEmptyFoldersOpen(value => !value)}
            style={{ flexDirection: "row", alignItems: "center", gap: space.xs, alignSelf: "flex-start", minHeight: 32 }}>
            <Icon name={emptyFoldersOpen ? "ChevronDown" : "ChevronRight"} size={14} color={colors.foregroundMuted} />
            <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small, fontWeight: "600" }}>{t("designLibrary.emptyFolders", { count: empty.length })}</Text>
          </Pressable>
          {emptyFoldersOpen ? <View style={{ gap: space.xs }}>{empty.map(item => narrow ? folderRow(item) : folderCard(item))}</View> : null}
        </View> : null}
      </View>;
    })();
  const cards = query.isPending ? <Skeleton theme={theme} rows={4} /> : visible.length === 0 ? <EmptyState theme={theme} icon="PenTool" tone="neutral"
    title={designs.length ? t("designLibrary.emptyFilteredTitle") : t("designLibrary.emptyTitle")}
    message={designs.length ? t("designLibrary.emptyFilteredMessage") : t("designLibrary.emptyMessage")} />
    : <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 22 }}>
      {visible.map(design => {
        const id = designId(design);
        const exporting = busy === `export:${id}`, cleaning = busy === `clean:${id}`;
        const comments = commentCountOf(design);
        const pool = design.poolId ? poolName.get(design.poolId) ?? design.poolId : null;
        const groups = new Set((design.artboardRefs ?? []).map(item => item.group).filter((value): value is string => Boolean(value)));
        const artboards = (design.artboardRefs ?? []).length;
        const subtitle = [t("designLibrary.cardMeta", { stages: Math.max(groups.size, artboards > 0 ? 1 : 0), artboards, reports: design.reportCount ?? 0 }), pool, design.noteTitle ?? t("designLibrary.noNote")].filter(Boolean).join(" · ");
        return <View key={id} style={{ flexGrow: 1, flexBasis: narrow ? "100%" : 280, minWidth: narrow ? "100%" : 240, maxWidth: narrow ? "100%" : 360,
            borderRadius: radius.lg, overflow: "hidden", backgroundColor: colors.surface1, borderWidth: hairline, borderColor: colors.border, opacity: design.archived ? 0.9 : 1 }}>
          <Pressable accessibilityRole="button" accessibilityLabel={t("designLibrary.openWhiteboard", { title: design.title })}
            onPress={() => openDesign(design)}
            style={({ hovered }: { pressed: boolean; hovered?: boolean }) => ({ backgroundColor: hovered ? toneColor(theme, "accent", "soft") : "transparent" })}>
            <DesignThumb theme={theme} design={design} />
            <View style={{ paddingHorizontal: space.md, paddingTop: space.sm, paddingBottom: space.xs, gap: 4 }}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                <Text numberOfLines={1} style={{ flex: 1, color: colors.foreground, fontSize: fontSize.body, fontWeight: "600" }}>{design.title}</Text>
                {designChip(design)}
              </View>
              <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{subtitle}</Text>
              <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{design.commit
                ? t("designLibrary.commitTime", { commit: design.commit.slice(0, 7), time: design.createdAt ? relativeTime(design.createdAt) : "" })
                : t("designLibrary.noCommit")}</Text>
            </View>
          </Pressable>
          <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 4, paddingHorizontal: space.sm, paddingBottom: space.sm }}>
            <Button theme={theme} label={t("designLibrary.renameDesign")} icon="Pencil" size="sm" variant="ghost" disabled={busy !== null} onPress={() => { setError(null); setRenameTarget({ design, title: design.title }); }} />
            <Button theme={theme} label={exporting ? t("designLibrary.exporting") : t("designLibrary.exportHtml")} icon="FileDown" size="sm" variant="ghost" busy={exporting} disabled={busy !== null} onPress={() => void runExport(design)} />
            {comments > 0 ? <Button theme={theme} label={t("designLibrary.commentsButton", { count: comments })} icon="MessageSquareText" size="sm" variant="ghost" onPress={() => setCommentsDesign(design)} /> : null}
            <Button theme={theme} label={cleaning ? t("designLibrary.cleaning") : t("designLibrary.clean")} icon="Trash2" size="sm" variant="ghost" tone="danger" disabled={busy !== null} onPress={() => setPendingClean(design)} />
          </View>
        </View>;
      })}
    </View>;

  const reportFilterButton = (value: "all" | "research" | "review" | "verify", label: string) => {
    const selected = reportFilter === value;
    return <Pressable key={value} accessibilityRole="button" accessibilityLabel={label} onPress={() => setReportFilter(value)}
      style={{ minHeight: 28, paddingHorizontal: 10, justifyContent: "center", borderRadius: radius.full, borderWidth: hairline,
        borderColor: selected ? colors.accent : colors.border, backgroundColor: selected ? toneColor(theme, "accent", "soft") : colors.surface1 }}>
      <Text style={{ color: selected ? colors.foreground : colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: selected ? "600" : "400" }}>{label}</Text>
    </Pressable>;
  };
  const exports = exportsQuery.data?.exports ?? [];
  const reportsExportTab = <View style={{ gap: space.lg }}>
    <View style={{ gap: space.sm }}>
      <Text style={{ color: colors.foreground, fontSize: fontSize.title, fontWeight: "700" }}>{t("designLibrary.attachedReportsTitle", { count: attachedReports.length + legacyReports.length })}</Text>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs + 2 }}>
        {reportFilterButton("all", t("designLibrary.reportFilterAll"))}
        {reportFilterButton("research", t("designLibrary.reportFilterResearch"))}
        {reportFilterButton("review", t("designLibrary.reportFilterReview"))}
        {reportFilterButton("verify", t("designLibrary.reportFilterVerify"))}
      </View>
      {visibleAttachedReports.length === 0 && visibleLegacyReports.length === 0 ? <View style={{ padding: space.lg, alignItems: "center" }}>
        <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small }}>{t("designLibrary.attachedReportsEmpty")}</Text>
      </View> : <View style={{ gap: space.xs + 2 }}>
        {visibleAttachedReports.map(report => {
          const badgeTone = report.kind === "verify" ? "success" as const : report.kind === "review" ? "warning" as const : "info" as const;
          return <Pressable key={`${report.designKey}/${report.designSlug}/${report.id}`} accessibilityRole="button" accessibilityLabel={t("designLibrary.openReport", { title: report.title })}
            onPress={() => {
              const owner = allDesigns.find(design => design.key === report.designKey && design.slug === report.designSlug);
              if (owner) openDesign(owner, report.id);
              else setError(t("designLibrary.reportDesignMissing"));
            }}
            style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: space.sm, paddingHorizontal: space.md, paddingVertical: space.sm, borderRadius: radius.md,
              borderWidth: hairline, borderColor: colors.border, backgroundColor: pressed ? colors.surface2 : colors.surface1 })}>
            <Icon name="FileText" size={16} color={colors.accent} />
            <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
              <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: fontSize.small, fontWeight: "600" }}>{report.title}</Text>
              <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{`${report.designTitle}${report.baselineVersion ? ` · ${report.baselineVersion}` : ""} · ${relativeTime(report.updatedAt)}`}</Text>
            </View>
            {statusChip(reportKindLabel(report.kind), badgeTone)}
            <Icon name="ChevronRight" size={14} color={colors.foregroundMuted} />
          </Pressable>;
        })}
        {visibleLegacyReports.map(entry => <Pressable key={designId(entry)} accessibilityRole="button" accessibilityLabel={t("designLibrary.openReport", { title: entry.title })}
          onPress={() => openDesign(entry)}
          style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: space.sm, paddingHorizontal: space.md, paddingVertical: space.sm, borderRadius: radius.md,
            borderWidth: hairline, borderColor: colors.border, backgroundColor: pressed ? colors.surface2 : colors.surface1 })}>
          <Icon name="FileText" size={16} color={colors.accent} />
          <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
            <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: fontSize.small, fontWeight: "600" }}>{entry.title}</Text>
            <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{`${entry.noteTitle ?? t("designLibrary.noNote")} · ${relativeTime(entry.updatedAt ?? entry.createdAt)}`}</Text>
          </View>
          {statusChip(t("designLibrary.legacyReportTag"), "info")}
          <Icon name="ChevronRight" size={14} color={colors.foregroundMuted} />
        </Pressable>)}
      </View>}
    </View>
    <View style={{ gap: space.sm }}>
      <Text style={{ color: colors.foreground, fontSize: fontSize.title, fontWeight: "700" }}>{t("designLibrary.exportsTitle")}</Text>
      {exportsQuery.isError ? <Banner theme={theme} tone="danger" message={t("reportExport.recentFailed", { message: errorMessage(exportsQuery.error, "") })}
        action={{ label: t("designLibrary.retry"), onPress: () => void exportsQuery.refetch() }} /> : null}
      {exportsQuery.isPending && tab === "reports" ? <Skeleton theme={theme} rows={2} /> : exports.length === 0
        ? <View style={{ padding: space.lg, alignItems: "center" }}><Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small }}>{t("designLibrary.exportsEmpty")}</Text></View>
        : <View style={{ gap: space.xs + 2 }}>
          {exports.map(record => {
            const serving = record.status === "serving";
            const stopping = exportBusy === `stop:${record.id}`, reexporting = exportBusy === `reexport:${record.id}`;
            return <View key={record.id} style={{ paddingHorizontal: space.md, paddingVertical: space.sm, gap: space.xs, borderRadius: radius.md, borderWidth: hairline, borderColor: colors.border, backgroundColor: colors.surface1 }}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
                <Text numberOfLines={1} style={{ flex: 1, color: colors.foreground, fontSize: fontSize.small, fontWeight: "600" }}>{record.title}</Text>
                {statusChip(serving ? t("reportExport.statusServing") : t("reportExport.statusStopped"), serving ? "success" : "warning")}
              </View>
              <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>
                {`${t("designLibrary.exportScope", { scope: scopeLabel(record.scope) })} · ${t("designLibrary.exportSnapshot", { time: new Date(record.snapshotAt).toLocaleString(currentLanguage()) })}`}
              </Text>
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs }}>
                {record.url ? <Button theme={theme} label={t("reportExport.copy")} icon="Copy" size="sm" variant="ghost" onPress={() => copyExportLink(record)} /> : null}
                {serving ? <Button theme={theme} label={stopping ? t("reportExport.stopping") : t("designLibrary.stopService")} icon="Square" size="sm" variant="ghost" tone="danger" busy={stopping} disabled={exportBusy !== null} onPress={() => void stopExport(record)} /> : null}
                <Button theme={theme} label={reexporting ? t("reportExport.reexporting") : t("designLibrary.reexportAction")} icon="RefreshCw" size="sm" variant="ghost" busy={reexporting} disabled={exportBusy !== null} onPress={() => void reexportRecord(record)} />
              </View>
            </View>;
          })}
        </View>}
    </View>
  </View>;

  if (!open) return null;

  if (selected !== null) {
    const selectedComments = commentCountOf(selected);
    const selectedRoot = screen && !fullScreen
      ? { flex: 1, minHeight: 0 }
      : { position: (fullScreen && Platform?.OS === "web" ? "fixed" : "absolute") as never, top: 0, right: 0, bottom: 0, left: 0, zIndex: fullScreen ? 100 : 60 };
    return <View style={{ ...selectedRoot, backgroundColor: colors.surface0, ...(fullScreen ? { boxShadow: "0 0 0 100vmax rgba(0,0,0,0.45)" } : {}) }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, paddingHorizontal: narrow ? space.md : space.xl, paddingVertical: space.sm, borderBottomWidth: hairline, borderBottomColor: colors.border, backgroundColor: colors.surface1 }}>
        <Button theme={theme} label={direct ? t("designLibrary.backToBoard") : t("designLibrary.designsHome")} icon="ArrowLeft" size="sm" variant="ghost"
          onPress={() => { if (direct) onClose(); else { setSelected(null); setSelectedReportId(null); } }} accessibilityLabel={direct ? t("designLibrary.backToBoard") : t("designLibrary.backToDesigns")} />
        <View style={{ flexGrow: 1, minWidth: 80, gap: 1 }}>
          <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: fontSize.body, fontWeight: "600" }}>{selected.title}</Text>
          <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>
            {selected.live ? t("designLibrary.liveShort") : selected.archived ? t("designLibrary.archivedSnapshotShort") : t("designLibrary.snapshotShort")}
            {selected.noteTitle ? ` · ${selected.noteTitle}` : ""}
            {selectedComments > 0 ? ` · ${t("designLibrary.commentsCount", { count: selectedComments })}` : ""}
          </Text>
        </View>
        {selected.kind === "report" ? null : <Button theme={theme} label={t("designLibrary.renameDesign")} icon="Pencil" size="sm" onPress={() => { setError(null); setRenameTarget({ design: selected, title: selected.title }); }} />}
        <Button theme={theme} label={t("designLibrary.storageTitle")} icon="HardDrive" size="sm" onPress={() => setStorageOpen(true)} />
      </View>
      <View style={{ flex: 1, minHeight: 0, minWidth: 0 }}>
        <DesignCanvasView theme={theme} entry={selected} openAgent={openAgent} compact={narrow} initialReportId={selectedReportId} initialArtboardId={selectedArtboardId} />
      </View>
    </View>;
  }

  const title = tab === "reports" ? t("designLibrary.reportsTitle") : currentFolder ? currentFolder.title : t("designLibrary.title");
  const subtitle = tab === "reports"
    ? t("designLibrary.reportsSubtitle", { reports: attachedReports.length + legacyReports.length })
    : currentFolder
      ? t("designLibrary.folderSubtitle", { total: currentFolder.designs.length, artboards: currentFolder.designs.reduce((sum, design) => sum + (design.artboardRefs ?? []).length, 0) })
      : t("designLibrary.subtitle", { total: designs.length, archived: archivedCount });
  const tabs = <View accessibilityRole="tablist" style={{ flexDirection: "row", gap: 4, padding: 3, borderRadius: radius.md, borderWidth: hairline, borderColor: colors.border, backgroundColor: colors.surface0, ...(narrow ? { flex: 1, minWidth: 0 } : {}) }}>
    {(["designs", "reports"] as const).map(value => {
      const active = tab === value;
      const label = value === "designs" ? t("designLibrary.tabDesigns") : t("designLibrary.tabReports");
      const text = value === "designs"
        ? t("designLibrary.tabDesignsCount", { count: designs.length })
        : t("designLibrary.tabReportsCount", { count: attachedReports.length + legacyReports.length });
      return <Pressable key={value} accessibilityRole="tab" accessibilityLabel={label} onPress={() => { setTab(value); if (value === "reports") setFolder(null); }}
        style={{ minHeight: 30, paddingHorizontal: 10, justifyContent: "center", alignItems: "center", ...(narrow ? { flex: 1, minWidth: 0 } : {}), borderRadius: radius.sm, backgroundColor: active ? colors.surface1 : "transparent", borderWidth: hairline, borderColor: active ? colors.border : "transparent" }}>
        <Text numberOfLines={1} style={{ color: active ? colors.foreground : colors.foregroundMuted, fontSize: fontSize.small, fontWeight: active ? "600" : "400" }}>{text}</Text>
      </Pressable>;
    })}
  </View>;
  const folderActions = tab === "designs" && currentFolder && currentFolder.key !== "reports" ? <>
    <Button theme={theme} label={t("designLibrary.editFolder")} icon="Pencil" size="sm" onPress={() => { setError(null); setFolderEdit({ key: currentFolder.key, title: currentFolder.title, note: currentFolder.note || currentFolder.designs.find(design => design.folderNote)?.folderNote || "" }); }} />
    <Button theme={theme} label={t("designLibrary.newDesign")} icon="Plus" size="sm" onPress={() => { setError(null); setCreateTarget({ folderKey: currentFolder.key, title: "" }); }} />
  </> : tab === "designs" && !currentFolder ? <Button theme={theme} label={t("designLibrary.newFolder")} icon="FolderPlus" size="sm" onPress={() => { setError(null); setNewFolder({ title: "", note: "" }); }} /> : null;
  const searchField = <SearchField theme={theme} value={search} onChangeText={setSearch} placeholder={t("designLibrary.searchPlaceholder")} accessibilityLabel={t("designLibrary.searchPlaceholder")} />;
  const rootStyle = screen ? { flex: 1, minHeight: 0 } : { position: "absolute" as const, top: 0, right: 0, bottom: 0, left: 0, zIndex: 60 };
  return <>
    <View style={{ ...rootStyle, backgroundColor: colors.surface0 }}>
      <View style={{ flex: 1, minHeight: 0, minWidth: 0 }}>
        {narrow ? <>
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, paddingHorizontal: space.md, paddingTop: space.md, paddingBottom: space.sm, borderBottomWidth: hairline, borderBottomColor: colors.border, backgroundColor: colors.surface1 }}>
            {currentFolder ? <IconButton theme={theme} icon="ArrowLeft" label={t("designLibrary.backToFolders")} onPress={() => setFolder(null)} /> : <Icon name={tab === "reports" ? "FileText" : "PenTool"} size={18} color={colors.accent} />}
            <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
              <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: fontSize.title, fontWeight: "700" }}>{title}</Text>
              <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{subtitle}</Text>
            </View>
            <IconButton theme={theme} icon="RefreshCw" label={t("designLibrary.syncSnapshots")} onPress={() => void syncSnapshots()} disabled={query.isFetching} />
            <IconButton theme={theme} icon="X" label={t("designLibrary.close")} onPress={onClose} />
          </View>
          <View style={{ paddingHorizontal: space.md, paddingTop: space.sm, paddingBottom: space.sm, gap: space.sm, borderBottomWidth: hairline, borderBottomColor: colors.border, backgroundColor: colors.surface1 }}>
            <View style={{ flexDirection: "row", minWidth: 0 }}>{tabs}</View>
            {tab === "designs" ? <View style={{ minWidth: 0 }}>{searchField}</View> : null}
            {folderActions ? <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs }}>{folderActions}</View> : null}
          </View>
        </> : <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, paddingHorizontal: space.xl, paddingVertical: space.md, borderBottomWidth: hairline, borderBottomColor: colors.border, backgroundColor: colors.surface1 }}>
          {currentFolder ? <Button theme={theme} label={t("designLibrary.backToFolders")} icon="ArrowLeft" size="sm" variant="ghost" onPress={() => setFolder(null)} accessibilityLabel={t("designLibrary.backToFolders")} /> : null}
          <Icon name={currentFolder ? "Folder" : "PenTool"} size={18} color={colors.accent} />
          <View style={{ flexGrow: 1, minWidth: 120, gap: 2 }}>
            <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: fontSize.heading, fontWeight: "700" }}>{title}</Text>
            <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{subtitle}</Text>
          </View>
          {tabs}
          {tab === "designs" ? <View style={{ flexGrow: 1, flexBasis: 220, maxWidth: 380, minWidth: 140 }}>
            {searchField}
          </View> : null}
          {folderActions}
          <Button theme={theme} label={t("designLibrary.storageTitle")} icon="HardDrive" size="sm" onPress={() => setStorageOpen(true)} />
          <Button theme={theme} label={t("designLibrary.syncSnapshots")} icon="RefreshCw" size="sm" busy={query.isFetching} onPress={() => void syncSnapshots()} />
          <Button theme={theme} label={t("designLibrary.close")} icon="X" size="sm" variant="ghost" onPress={onClose} />
        </View>}
        <View style={{ flex: 1, minHeight: 0, padding: narrow ? space.md : space.xl, gap: space.md }}>
          {query.isError ? <Banner theme={theme} tone="danger" message={t("designLibrary.loadFailed", { message: errorMessage(query.error, "") })}
            action={{ label: t("designLibrary.retry"), onPress: refresh }} /> : null}
          {error ? <Banner theme={theme} tone="danger" message={error} onDismiss={() => setError(null)} /> : null}
          {exported ? <View style={{ borderWidth: hairline, borderColor: toneColor(theme, "success", "line"), backgroundColor: toneColor(theme, "success", "soft"), borderRadius: radius.md, padding: space.md, gap: space.xs }}>
            <Text style={{ color: toneColor(theme, "success", "mark"), fontSize: fontSize.meta, fontWeight: "600" }}>{t("designLibrary.exportedTitle", { design: `${exported.key}/${exported.slug}` })}</Text>
            <Text selectable style={{ color: colors.foreground, fontSize: fontSize.small }}>{exported.url}</Text>
            <View style={{ flexDirection: "row", gap: space.sm }}>
              <Button theme={theme} label={t("reportExport.copy")} icon="Copy" size="sm" onPress={() => { void copyText(exported.url); toast.show(t("reportExport.copied"), { variant: "success" }); }} />
              <Button theme={theme} label={t("designLibrary.close")} size="sm" variant="ghost" onPress={() => setExported(null)} />
            </View>
          </View> : null}
          <View style={{ flex: 1, minHeight: 0, overflow: "scroll" as never, gap: space.md }}>
            {tab === "reports" ? reportsExportTab
              : direct && selected === null ? (query.isPending ? <Skeleton theme={theme} rows={4} /> : <EmptyState theme={theme} icon="PenTool" tone="neutral"
                title={t("designs.noLaunch")} message={t("designLibrary.emptyMessage")} />)
                : currentFolder ? cards
                  : query.isPending || designs.length === 0 ? folderCards
                    : <View style={{ gap: space.lg }}>
                      {needle ? null : recentBlock}
                      {folderCards}
                    </View>}
          </View>
        </View>
      </View>
    </View>
    <Modal title={t("designLibrary.storageTitle")} open={storageOpen} onOpenChange={setStorageOpen}>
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
          <Button theme={theme} label={t("designLibrary.close")} size="sm" onPress={() => setStorageOpen(false)} />
        </View>
      </Modal.Content>
    </Modal>
    <Modal title={t("designLibrary.cleanConfirmTitle")} open={pendingClean !== null} onOpenChange={value => { if (!value && !busy) setPendingClean(null); }}>
      <Modal.Content contentContainerStyle={{ padding: space.lg, gap: space.md }}>
        {pendingClean ? <>
          <Banner theme={theme} tone="danger" message={t("designLibrary.cleanConfirmMessage", { design: designId(pendingClean) })} />
          <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 18 }}>{t("designLibrary.cleanConfirmHint")}</Text>
          {error ? <Banner theme={theme} tone="danger" message={error} /> : null}
          <View style={{ flexDirection: "row", gap: space.sm }}>
            <Button theme={theme} label={t("designLibrary.cancel")} grow disabled={busy !== null} onPress={() => setPendingClean(null)} />
            <Button theme={theme} label={t("designLibrary.cleanConfirm")} icon="Trash2" tone="danger" grow busy={busy === `clean:${designId(pendingClean)}`} disabled={busy !== null} onPress={() => void runClean()} />
          </View>
        </> : null}
      </Modal.Content>
    </Modal>
    <Modal title={commentsDesign ? t("designLibrary.commentsTitle", { title: commentsDesign.title }) : t("designLibrary.commentsTitleEmpty")} open={commentsDesign !== null} onOpenChange={value => { if (!value) setCommentsDesign(null); }}>
      <Modal.Content contentContainerStyle={{ padding: space.lg, gap: space.sm }}>
        {commentsDesign ? <>
          <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{commentsDesign.key} / {commentsDesign.slug}</Text>
          {(commentsDesign.comments ?? []).length === 0 ? <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small }}>{t("designLibrary.commentsEmpty")}</Text>
            : (commentsDesign.comments ?? []).map(comment => <View key={comment.id} style={{ borderWidth: hairline, borderColor: colors.border, borderRadius: radius.md, backgroundColor: colors.surface1, padding: space.sm, gap: space.xxs }}>
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs, alignItems: "center" }}>
                {comment.number !== undefined ? <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>#{comment.number}</Text> : null}
                {comment.author ? <Text style={{ color: colors.foreground, fontSize: fontSize.meta, fontWeight: "600" }}>{comment.author}</Text> : null}
                {comment.status ? <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{comment.status}</Text> : null}
                {comment.artboardId ? <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{comment.artboardId}</Text> : null}
              </View>
              <Text style={{ color: colors.foreground, fontSize: fontSize.small, lineHeight: 19 }}>{comment.body}</Text>
              {comment.resolution ? <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{comment.resolution}</Text> : null}
            </View>)}
          <View style={{ flexDirection: "row", justifyContent: "flex-end" }}>
            <Button theme={theme} label={t("designLibrary.close")} size="sm" onPress={() => setCommentsDesign(null)} />
          </View>
        </> : null}
      </Modal.Content>
    </Modal>
    <Modal title={t("designLibrary.editFolder")} open={folderEdit !== null} onOpenChange={value => { if (!value && !busy) setFolderEdit(null); }}>
      <Modal.Content contentContainerStyle={{ padding: space.lg, gap: space.md }}>
        {folderEdit ? <>
          {error ? <Banner theme={theme} tone="danger" message={error} /> : null}
          <TextField theme={theme} label={t("designLibrary.folderTitle")} value={folderEdit.title} onChangeText={title => setFolderEdit({ ...folderEdit, title })} placeholder={t("designLibrary.folderTitle")} />
          <TextField theme={theme} label={t("designLibrary.folderNote")} value={folderEdit.note} onChangeText={note => setFolderEdit({ ...folderEdit, note })} placeholder={t("designLibrary.folderNote")} multiline minHeight={96} />
          <View style={{ flexDirection: "row", gap: space.sm }}>
            <Button theme={theme} label={t("designLibrary.cancel")} grow disabled={busy !== null} onPress={() => setFolderEdit(null)} />
            <Button theme={theme} label={t("designLibrary.save")} grow variant="primary" busy={busy === "folder"} disabled={busy !== null} onPress={() => void saveFolder()} />
          </View>
        </> : null}
      </Modal.Content>
    </Modal>
    <Modal title={t("designLibrary.newFolder")} open={newFolder !== null} onOpenChange={value => { if (!value && !busy) setNewFolder(null); }}>
      <Modal.Content contentContainerStyle={{ padding: space.lg, gap: space.md }}>
        {newFolder ? <>
          {error ? <Banner theme={theme} tone="danger" message={error} /> : null}
          <TextField theme={theme} label={t("designLibrary.folderTitle")} value={newFolder.title} onChangeText={title => setNewFolder({ ...newFolder, title })} placeholder={t("designLibrary.nameRequired")} />
          <TextField theme={theme} label={t("designLibrary.folderNote")} value={newFolder.note} onChangeText={note => setNewFolder({ ...newFolder, note })} placeholder={t("designLibrary.folderNote")} multiline minHeight={80} />
          <View style={{ flexDirection: "row", gap: space.sm }}>
            <Button theme={theme} label={t("designLibrary.cancel")} grow disabled={busy !== null} onPress={() => setNewFolder(null)} />
            <Button theme={theme} label={t("designLibrary.newFolder")} icon="FolderPlus" grow variant="primary" busy={busy === "folder-create"} disabled={busy !== null} onPress={() => void saveNewFolder()} />
          </View>
        </> : null}
      </Modal.Content>
    </Modal>
    <Modal title={t("designLibrary.renameDesign")} open={renameTarget !== null} onOpenChange={value => { if (!value && !busy) setRenameTarget(null); }}>
      <Modal.Content contentContainerStyle={{ padding: space.lg, gap: space.md }}>
        {renameTarget ? <>
          {error ? <Banner theme={theme} tone="danger" message={error} /> : null}
          <TextField theme={theme} label={t("designLibrary.renameDesign")} value={renameTarget.title} onChangeText={title => setRenameTarget({ ...renameTarget, title })} placeholder={t("designLibrary.renameDesign")} />
          <View style={{ flexDirection: "row", gap: space.sm }}>
            <Button theme={theme} label={t("designLibrary.cancel")} grow disabled={busy !== null} onPress={() => setRenameTarget(null)} />
            <Button theme={theme} label={t("designLibrary.save")} grow variant="primary" busy={busy === "rename"} disabled={busy !== null} onPress={() => void saveRename()} />
          </View>
        </> : null}
      </Modal.Content>
    </Modal>
    <Modal title={t("designLibrary.newDesign")} open={createTarget !== null} onOpenChange={value => { if (!value && !busy) setCreateTarget(null); }}>
      <Modal.Content contentContainerStyle={{ padding: space.lg, gap: space.md }}>
        {createTarget ? <>
          {error ? <Banner theme={theme} tone="danger" message={error} /> : null}
          <TextField theme={theme} label={t("designLibrary.folderTitle")} value={createTarget.title} onChangeText={title => setCreateTarget({ ...createTarget, title })} placeholder={t("designLibrary.nameRequired")} />
          <View style={{ flexDirection: "row", gap: space.sm }}>
            <Button theme={theme} label={t("designLibrary.cancel")} grow disabled={busy !== null} onPress={() => setCreateTarget(null)} />
            <Button theme={theme} label={t("designLibrary.newDesign")} icon="Plus" grow variant="primary" busy={busy === "create"} disabled={busy !== null} onPress={() => void saveCreate()} />
          </View>
        </> : null}
      </Modal.Content>
    </Modal>
  </>;
}
