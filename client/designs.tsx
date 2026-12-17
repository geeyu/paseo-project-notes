import { t } from "../shared/text";
import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon, Modal, copyText, useToast } from "@getpaseo/plugin/client/react-native";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { Platform, Text, View, useWindowDimensions } from "react-native";
import { designLibraryArtboardRpc, designLibraryCleanRpc, designLibraryListRpc, reportExportRpc } from "../shared/report-rpc";
import type { DesignArtboardRef, DesignLibraryEntryView } from "../shared/report";
import { Banner, Button, EmptyState, IconButton, SearchField, Skeleton, fontSize, hairline, radius, relativeTime, space, toneColor } from "./kit";

type LibraryFilter = "all" | "active" | "archived" | "commented";

const REPOSITORY_PATH = "plugin-data/project-notes/designs";

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

/** True when the design has comments; the count lives on the entry from the list RPC. */
function commentCountOf(design: DesignLibraryEntryView): number {
  return design.commentCount ?? design.comments?.length ?? 0;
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
  const caption = t("designLibrary.thumbCaption", { count: design.artboardRefs.length || design.artboards.length });
  if (Platform?.OS === "web" && html !== null) {
    return <View style={{ height: 132, overflow: "hidden", borderBottomWidth: hairline, borderBottomColor: colors.border, backgroundColor: colors.surface2, pointerEvents: "none" } as never}>
      <div style={{ width: "100%", height: "100%", overflow: "hidden", position: "relative" }}>
        <iframe
          title={t("designLibrary.thumbIframe", { title: design.title })}
          sandbox="allow-scripts"
          srcDoc={html}
          style={{ border: 0, width, height: 900, transform: `scale(${0.22})`, transformOrigin: "top left", pointerEvents: "none", background: "#fff" }}
          tabIndex={-1}
          aria-hidden="true"
        />
      </div>
      <View style={{ position: "absolute", left: 0, right: 0, bottom: 0, paddingHorizontal: space.sm, paddingVertical: 4, backgroundColor: colors.surface2 }}>
        <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{caption}</Text>
      </View>
    </View>;
  }
  return <View style={{ height: 132, borderBottomWidth: hairline, borderBottomColor: colors.border, backgroundColor: colors.surface2, padding: space.md, gap: 7 }}>
    <View style={{ height: 10, width: "60%", borderRadius: 5, backgroundColor: colors.border }} />
    <View style={{ height: 10, width: "40%", borderRadius: 5, backgroundColor: colors.border }} />
    <View style={{ flexDirection: "row", gap: 6, marginTop: 2 }}>
      {[0, 1, 2].map(index => <View key={index} style={{ flex: 1, height: 40, borderRadius: 6, borderWidth: hairline, borderColor: index === 0 ? colors.accent : colors.border, backgroundColor: index === 0 ? toneColor(theme, "accent", "soft") : colors.surface1 }} />)}
    </View>
    <Text numberOfLines={1} style={{ marginTop: "auto", color: colors.foregroundMuted, fontSize: fontSize.meta }}>{caption}</Text>
  </View>;
}

/** Design library: browse snapshots (including archived tasks), preview artboards, present slides, export HTML or clean explicitly. */
export function DesignsPanel({ theme, open, onClose, onOpenSlides, onOpenDesign }: {
  theme: PluginTheme;
  open: boolean;
  onClose(): void;
  onOpenSlides(design: DesignLibraryEntryView, artboardId?: string): void;
  /** Opens the live designer; when absent the card falls back to the read-only slideshow. */
  onOpenDesign?(design: DesignLibraryEntryView): void;
}) {
  const { colors } = theme;
  const toast = useToast();
  const queryClient = useQueryClient();
  const loadDesigns = useRpc(designLibraryListRpc);
  const cleanDesign = useRpc(designLibraryCleanRpc);
  const exportReport = useRpc(reportExportRpc);
  const { width } = useWindowDimensions();
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState<LibraryFilter>("all");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [exported, setExported] = useState<{ key: string; slug: string; url: string } | null>(null);
  const [pendingClean, setPendingClean] = useState<DesignLibraryEntryView | null>(null);
  const [commentsDesign, setCommentsDesign] = useState<DesignLibraryEntryView | null>(null);
  const query = useQuery({
    queryKey: ["project-notes", "design-library", "list"],
    enabled: open,
    retry: false,
    staleTime: 15_000,
    refetchOnWindowFocus: false,
    queryFn: () => loadDesigns({}),
  });
  const designs = query.data?.designs ?? [];
  const archivedCount = useMemo(() => designs.filter(design => design.archived).length, [designs]);
  const activeCount = designs.length - archivedCount;
  const commentedCount = useMemo(() => designs.filter(design => commentCountOf(design) > 0).length, [designs]);
  const needle = search.trim().toLowerCase();
  const visible = useMemo(() => designs.filter(design => {
    if (filter === "active" && design.archived) return false;
    if (filter === "archived" && !design.archived) return false;
    if (filter === "commented" && commentCountOf(design) === 0) return false;
    if (!needle) return true;
    return [design.title, design.noteTitle ?? "", design.noteId ?? "", design.slug, design.key, design.description ?? ""].join(" ").toLowerCase().includes(needle);
  }).sort((a, b) => (b.updatedAt ?? b.createdAt).localeCompare(a.updatedAt ?? a.createdAt)), [designs, filter, needle]);
  const designId = (design: DesignLibraryEntryView) => `${design.key}/${design.slug}`;
  const refresh = () => void query.refetch();
  const syncSnapshots = async () => {
    await query.refetch();
    toast.show(t("designLibrary.syncedToast"), { variant: "success" });
  };
  const openRepository = () => {
    void copyText(REPOSITORY_PATH);
    toast.show(t("designLibrary.repoCopied", { path: REPOSITORY_PATH }), { variant: "success" });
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

  const statusChip = (label: string, tone: "success" | "warning") => <View style={{ borderRadius: radius.full, paddingHorizontal: 8, paddingVertical: 2,
    borderWidth: hairline, borderColor: toneColor(theme, tone, "line"), backgroundColor: toneColor(theme, tone, "soft") }}>
    <Text style={{ color: toneColor(theme, tone, "mark"), fontSize: fontSize.meta, fontWeight: "600" }}>{label}</Text>
  </View>;
  const filterChip = (value: LibraryFilter, label: string, count: number) => {
    const selected = filter === value;
    return <Button key={value} theme={theme} size="sm" label={`${label} ${count}`} variant={selected ? "primary" : "secondary"} onPress={() => setFilter(value)} accessibilityLabel={label} />;
  };
  const narrow = width > 0 && width < 900;
  const sideRows: Array<[string, string, boolean?]> = [
    [t("designLibrary.storageRepo"), t("designLibrary.repoPath")],
    [t("designLibrary.storageRule"), t("designLibrary.storageRuleValue")],
    [t("designLibrary.storageSave"), t("designLibrary.storageSaveValue")],
    [t("designLibrary.storageArchive"), t("designLibrary.storageArchiveValue")],
    [t("designLibrary.storageDelete"), t("designLibrary.storageDeleteValue")],
    [t("designLibrary.storageClean"), t("designLibrary.storageCleanValue")],
  ];
  const sideNotes: Array<{ title: string; body: string; tone?: "warning" | "accent" }> = [
    { title: t("designLibrary.noteGitTitle"), body: t("designLibrary.noteGitBody") },
    { title: t("designLibrary.noteBoundaryTitle"), body: t("designLibrary.noteBoundaryBody"), tone: "warning" },
    { title: t("designLibrary.noteCleanTitle"), body: t("designLibrary.noteCleanBody") },
    { title: t("designLibrary.noteLegacyTitle"), body: t("designLibrary.noteLegacyBody") },
    { title: t("designLibrary.noteCanvasTitle"), body: t("designLibrary.noteCanvasBody") },
  ];

  const cards = query.isPending ? <Skeleton theme={theme} rows={4} /> : visible.length === 0 ? <EmptyState theme={theme} icon="Library" tone="neutral"
    title={designs.length ? t("designLibrary.emptyFilteredTitle") : t("designLibrary.emptyTitle")}
    message={designs.length ? t("designLibrary.emptyFilteredMessage") : t("designLibrary.emptyMessage")} />
    : <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.md }}>
      {visible.map(design => {
        const id = designId(design);
        const exporting = busy === `export:${id}`, cleaning = busy === `clean:${id}`;
        const comments = commentCountOf(design);
        return <View key={id} style={{ flexGrow: 1, flexBasis: narrow ? "100%" : 300, minWidth: 240, maxWidth: "100%", borderWidth: hairline, borderColor: colors.border,
          borderRadius: radius.lg, overflow: "hidden", backgroundColor: design.archived ? colors.surface2 : colors.surface1, opacity: design.archived ? 0.92 : 1 }}>
          <DesignThumb theme={theme} design={design} />
          <View style={{ padding: space.md, gap: space.xs + 2 }}>
            <Text numberOfLines={2} style={{ color: colors.foreground, fontSize: fontSize.body, fontWeight: "600", lineHeight: 20 }}>{design.title}</Text>
            <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.xs }}>
              {design.live ? statusChip(t("designLibrary.liveTag"), "warning") : null}
              {statusChip(design.archived ? t("designLibrary.archivedTag") : t("designLibrary.activeTag"), design.archived ? "warning" : "success")}
              <View style={{ borderRadius: radius.sm, backgroundColor: colors.surface2, paddingHorizontal: 6, paddingVertical: 1 }}>
                <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{design.key}</Text>
              </View>
            </View>
            {design.description ? <Text numberOfLines={2} style={{ color: colors.foregroundMuted, fontSize: fontSize.small, lineHeight: 18 }}>{design.description}</Text> : null}
            <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{design.noteTitle ?? t("designLibrary.noNote")}</Text>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs + 2 }}>
              <View style={{ borderRadius: radius.sm, backgroundColor: colors.surface2, paddingHorizontal: 6, paddingVertical: 1 }}>
                <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{t("designLibrary.slugTag", { slug: design.slug })}</Text>
              </View>
              <View style={{ borderRadius: radius.sm, backgroundColor: colors.surface2, paddingHorizontal: 6, paddingVertical: 1 }}>
                <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{t("designLibrary.artboardCount", { count: design.artboards.length })}</Text>
              </View>
            </View>
            <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{design.commit
              ? t("designLibrary.commitTime", { commit: design.commit.slice(0, 7), time: design.createdAt ? relativeTime(design.createdAt) : "" })
              : t("designLibrary.noCommit")}</Text>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs + 2, marginTop: space.xs }}>
              <Button theme={theme} label={t("designLibrary.openDesign")} icon="ExternalLink" size="sm" disabled={design.artboardRefs.length === 0}
                onPress={() => { if (onOpenDesign) { onClose(); onOpenDesign(design); } else { onClose(); onOpenSlides(design); } }} />
              <Button theme={theme} label={t("designLibrary.review")} icon="Presentation" size="sm" disabled={design.artboardRefs.length === 0}
                onPress={() => { onClose(); onOpenSlides(design); }} />
              {comments > 0 ? <Button theme={theme} label={t("designLibrary.commentsButton", { count: comments })} icon="MessageSquareText" size="sm" onPress={() => setCommentsDesign(design)} /> : null}
              <Button theme={theme} label={exporting ? t("designLibrary.exporting") : t("designLibrary.exportHtml")} icon="FileDown" size="sm" busy={exporting} disabled={busy !== null} onPress={() => void runExport(design)} />
              <Button theme={theme} label={cleaning ? t("designLibrary.cleaning") : t("designLibrary.clean")} icon="Trash2" size="sm" tone="danger" disabled={busy !== null} onPress={() => setPendingClean(design)} />
            </View>
          </View>
        </View>;
      })}
    </View>;

  const side = <View style={{ width: narrow ? "100%" : 280, flexShrink: 0, gap: space.md, padding: space.md, borderLeftWidth: narrow ? 0 : hairline, borderTopWidth: narrow ? hairline : 0,
    borderColor: colors.border, backgroundColor: colors.surface1, borderBottomLeftRadius: narrow ? radius.lg : 0, borderBottomRightRadius: radius.lg }}>
    <View style={{ gap: space.xs }}>
      <Text style={{ color: colors.foreground, fontSize: fontSize.small, fontWeight: "600" }}>{t("designLibrary.storageTitle")}</Text>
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
  </View>;

  return <>
    <Modal title={t("designLibrary.title")} open={open} onOpenChange={value => { if (!value) onClose(); }}>
      <Modal.Content scrollable contentContainerStyle={{ padding: 0, gap: 0 }}>
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.sm, paddingHorizontal: space.lg, paddingVertical: space.md, borderBottomWidth: hairline, borderBottomColor: colors.border, backgroundColor: colors.surface1 }}>
          <View style={{ flexGrow: 1, minWidth: 180, gap: 2 }}>
            <Text style={{ color: colors.foreground, fontSize: fontSize.body, fontWeight: "700" }}>{t("designLibrary.title")}</Text>
            <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{t("designLibrary.subtitle", { total: designs.length, archived: archivedCount, repo: REPOSITORY_PATH })}</Text>
          </View>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs + 2 }}>
            <Button theme={theme} label={t("designLibrary.slides")} icon="Presentation" size="sm" disabled={visible.length === 0}
              onPress={() => { const first = visible[0]; if (first) { onClose(); onOpenSlides(first); } }} />
            <Button theme={theme} label={t("designLibrary.openRepo")} icon="GitBranch" size="sm" onPress={openRepository} />
            <Button theme={theme} label={t("designLibrary.syncSnapshots")} icon="RefreshCw" size="sm" busy={query.isFetching} onPress={() => void syncSnapshots()} />
          </View>
        </View>
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.sm, paddingHorizontal: space.lg, paddingVertical: space.sm, borderBottomWidth: hairline, borderBottomColor: colors.border }}>
          <View style={{ flexGrow: 1, flexBasis: 200, minWidth: 160 }}>
            <SearchField theme={theme} value={search} onChangeText={setSearch} placeholder={t("designLibrary.searchPlaceholder")} accessibilityLabel={t("designLibrary.searchPlaceholder")} />
          </View>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs }}>
            {filterChip("all", t("designLibrary.filterAll"), designs.length)}
            {filterChip("active", t("designLibrary.filterActive"), activeCount)}
            {filterChip("archived", t("designLibrary.filterArchived"), archivedCount)}
            {filterChip("commented", t("designLibrary.filterCommented"), commentedCount)}
          </View>
          <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{t("designLibrary.sortLabel")}</Text>
        </View>
        <View style={{ flexDirection: narrow ? "column" : "row", alignItems: "flex-start" }}>
          <View style={{ flexGrow: 1, flexShrink: 1, flexBasis: 0, minWidth: 0, gap: space.md, padding: space.md, ...(narrow ? { width: "100%", flexBasis: "auto" } : {}) }}>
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
            {cards}
          </View>
          {side}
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
  </>;
}
