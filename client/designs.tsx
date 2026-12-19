import { t } from "../shared/text";
import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc, type PluginScreenProps } from "@getpaseo/plugin/client";
import { Icon, copyText, useToast } from "@getpaseo/plugin/client/react-native";
import { QueryClient, QueryClientProvider, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { Platform, Pressable, SafeAreaView, Text, View, useWindowDimensions } from "react-native";
import { designLibraryCleanRpc, designLibraryCreateRpc, designLibraryFolderRpc, designLibraryListRpc, designLibraryRenameRpc, reportExportRpc, reportListRpc, reportStopRpc } from "../shared/report-rpc";
import type { DesignLibraryEntryView, ExportRecord, ReportExportScopeInput } from "../shared/report";
import { readTaxonomyRpc } from "../shared/taxonomy";
import { Banner, Button, EmptyState, IconButton, SearchField, Skeleton, fontSize, hairline, radius, space } from "./kit";
import { DesignCanvasView } from "./design-canvas-view";
import { DesignCards, DesignFolderCards, DesignRecentBlock } from "./designs-cards";
import {
  DesignCleanModal, DesignCommentsModal, DesignCreateModal, DesignExportedBanner, DesignFolderEditModal, DesignNewFolderModal,
  DesignRenameModal, DesignReportsExportTab, DesignStorageModal,
} from "./designs-dialogs";

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

function designId(design: DesignLibraryEntryView): string {
  return `${design.key}/${design.slug}`;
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
export function DesignsPanel({ theme, open, onClose, focusNoteId = null, focusSlug = null, initialReportId = null, initialArtboardId = null, direct = false, screen = false, openAgent }: {
  theme: PluginTheme;
  open: boolean;
  onClose(): void;
  /** Standalone screen layout: fills its host instead of overlaying the board panel. */
  screen?: boolean;
  /** Opens the design itself in a large overlay straight from a task card, without stopping at folders or lists. */
  direct?: boolean;
  /** A task whose design should open straight away (e.g. 「打开设计稿」 from a task card or detail). */
  focusNoteId?: string | null;
  /** A specific design under that task (one of several); absent opens the newest. */
  focusSlug?: string | null;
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
  const closeSelected = () => {
    if (direct) onClose();
    else {
      setSelected(null);
      setSelectedReportId(null);
      setSelectedArtboardId(null);
    }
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
    const owned = allDesigns
      .filter(design => design.noteId === focusNoteId || design.key === focusNoteId || design.key === `note-${focusNoteId}`)
      .sort((a, b) => (b.updatedAt ?? b.createdAt ?? "").localeCompare(a.updatedAt ?? a.createdAt ?? ""));
    const match = (focusSlug ? owned.find(design => design.slug === focusSlug) : undefined) ?? owned[0];
    if (match) {
      setSelected(match);
      setSelectedReportId(initialReportId);
      setSelectedArtboardId(initialArtboardId);
    }
  }, [open, selected, focusNoteId, focusSlug, initialReportId, initialArtboardId, allDesigns]);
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

  const scopeFromRecord = (record: ExportRecord): ReportExportScopeInput | null => {
    if (record.scope === "design") return record.designSlug ? { kind: "design", ...(record.designKey ? { key: record.designKey } : {}), slug: record.designSlug } : null;
    if (record.scope === "tasks") return record.itemIds?.length ? { kind: "tasks", itemIds: record.itemIds } : null;
    if (record.scope === "pool") return { kind: "pool", ...(record.poolId ? { poolId: record.poolId } : {}) };
    return { kind: "board" };
  };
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
  if (!open) return null;

  if (selected !== null) {
    const selectedRoot = screen && !fullScreen
      ? { flex: 1, minHeight: 0 }
      : { position: (fullScreen && Platform?.OS === "web" ? "fixed" : "absolute") as never, top: 0, right: 0, bottom: 0, left: 0, zIndex: fullScreen ? 100 : 60 };
    return <>
      <View style={{ ...selectedRoot, backgroundColor: colors.surface0, ...(fullScreen ? { boxShadow: "0 0 0 100vmax rgba(0,0,0,0.45)" } : {}) }}>
        <SafeAreaView style={{ flex: 1, backgroundColor: colors.surface0 }}>
          <View style={{ flex: 1, minHeight: 0, minWidth: 0 }}>
            <DesignCanvasView theme={theme} entry={selected} openAgent={openAgent} compact={narrow}
              initialReportId={selectedReportId} initialArtboardId={selectedArtboardId}
              onClose={closeSelected}
              {...(selected.kind === "report" ? {} : { onRenameDesign: () => { setError(null); setRenameTarget({ design: selected, title: selected.title }); } })}
              onOpenStorage={() => setStorageOpen(true)} />
          </View>
        </SafeAreaView>
      </View>
      <DesignStorageModal theme={theme} t={t} open={storageOpen} onClose={() => setStorageOpen(false)} />
      <DesignRenameModal
        theme={theme}
        t={t}
        target={renameTarget}
        error={error}
        busy={busy}
        onClose={() => setRenameTarget(null)}
        onTitleChange={title => setRenameTarget(current => current ? { ...current, title } : current)}
        onSave={() => void saveRename()}
      />
    </>;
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
          <DesignExportedBanner
            theme={theme}
            t={t}
            exported={exported}
            onCopy={url => { void copyText(url); toast.show(t("reportExport.copied"), { variant: "success" }); }}
            onClose={() => setExported(null)}
          />
          <View style={{ flex: 1, minHeight: 0, overflow: "scroll" as never, gap: space.md }}>
            {tab === "reports" ? <DesignReportsExportTab
              theme={theme}
              t={t}
              tab={tab}
              reportFilter={reportFilter}
              onReportFilterChange={setReportFilter}
              attachedReports={attachedReports}
              legacyReports={legacyReports}
              allDesigns={allDesigns}
              onOpenDesign={(design, reportId) => openDesign(design, reportId ?? null)}
              onReportMissing={() => setError(t("designLibrary.reportDesignMissing"))}
              exportsQuery={exportsQuery}
              exportBusy={exportBusy}
              onCopyExportLink={copyExportLink}
              onStopExport={record => void stopExport(record)}
              onReexportRecord={record => void reexportRecord(record)}
            />
              : direct && selected === null ? (query.isPending ? <Skeleton theme={theme} rows={4} /> : <EmptyState theme={theme} icon="PenTool" tone="neutral"
                title={t("designs.noLaunch")} message={t("designLibrary.emptyMessage")} />)
                : currentFolder ? <DesignCards
                  theme={theme} t={t} pending={query.isPending} visible={visible} designsCount={designs.length} narrow={narrow} busy={busy} poolName={poolName}
                  onOpenDesign={design => openDesign(design)}
                  onRename={design => { setError(null); setRenameTarget({ design, title: design.title }); }}
                  onExport={design => void runExport(design)}
                  onComments={setCommentsDesign}
                  onClean={setPendingClean}
                />
                  : query.isPending || designs.length === 0 ? <DesignFolderCards
                    theme={theme} t={t} pending={query.isPending} visibleFolders={visibleFolders} designsCount={designs.length} narrow={narrow}
                    emptyFoldersOpen={emptyFoldersOpen} onToggleEmptyFolders={() => setEmptyFoldersOpen(value => !value)}
                    onOpenFolder={setFolder}
                    onEditFolder={folder => { setError(null); setFolderEdit(folder); }}
                    onNewDesign={folderKey => { setError(null); setCreateTarget({ folderKey, title: "" }); }}
                  />
                    : <View style={{ gap: space.lg }}>
                      {needle ? null : <DesignRecentBlock theme={theme} t={t} recent={recent} onOpenDesign={design => openDesign(design)} />}
                      <DesignFolderCards
                        theme={theme} t={t} pending={query.isPending} visibleFolders={visibleFolders} designsCount={designs.length} narrow={narrow}
                        emptyFoldersOpen={emptyFoldersOpen} onToggleEmptyFolders={() => setEmptyFoldersOpen(value => !value)}
                        onOpenFolder={setFolder}
                        onEditFolder={folder => { setError(null); setFolderEdit(folder); }}
                        onNewDesign={folderKey => { setError(null); setCreateTarget({ folderKey, title: "" }); }}
                      />
                    </View>}
          </View>
        </View>
      </View>
    </View>
    <DesignStorageModal theme={theme} t={t} open={storageOpen} onClose={() => setStorageOpen(false)} />
    <DesignCleanModal
      theme={theme}
      t={t}
      target={pendingClean}
      error={error}
      busy={busy}
      onClose={() => setPendingClean(null)}
      onConfirm={() => void runClean()}
    />
    <DesignCommentsModal theme={theme} t={t} design={commentsDesign} onClose={() => setCommentsDesign(null)} />
    <DesignFolderEditModal
      theme={theme}
      t={t}
      target={folderEdit}
      error={error}
      busy={busy}
      onClose={() => setFolderEdit(null)}
      onChange={setFolderEdit}
      onSave={() => void saveFolder()}
    />
    <DesignNewFolderModal
      theme={theme}
      t={t}
      target={newFolder}
      error={error}
      busy={busy}
      onClose={() => setNewFolder(null)}
      onChange={setNewFolder}
      onSave={() => void saveNewFolder()}
    />
    <DesignRenameModal
      theme={theme}
      t={t}
      target={renameTarget}
      error={error}
      busy={busy}
      onClose={() => setRenameTarget(null)}
      onTitleChange={title => setRenameTarget(current => current ? { ...current, title } : current)}
      onSave={() => void saveRename()}
    />
    <DesignCreateModal
      theme={theme}
      t={t}
      target={createTarget}
      error={error}
      busy={busy}
      onClose={() => setCreateTarget(null)}
      onTitleChange={title => setCreateTarget(current => current ? { ...current, title } : current)}
      onSave={() => void saveCreate()}
    />
  </>;
}
