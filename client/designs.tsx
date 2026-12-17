import { t } from "../shared/text";
import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon, Modal, copyText, useToast } from "@getpaseo/plugin/client/react-native";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { Text, View } from "react-native";
import { designLibraryCleanRpc, designLibraryListRpc, reportExportRpc } from "../shared/report-rpc";
import type { DesignLibraryEntryView } from "../shared/report";
import { Banner, Button, EmptyState, IconButton, SearchField, Segmented, Skeleton, fontSize, hairline, radius, relativeTime, space, toneColor } from "./kit";

type LibraryFilter = "all" | "archived";

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

/** Design library: browse snapshots (including archived tasks), review artboards, export one or explicitly clean it. */
export function DesignsPanel({ theme, open, onClose }: { theme: PluginTheme; open: boolean; onClose(): void }) {
  const { colors } = theme;
  const toast = useToast();
  const queryClient = useQueryClient();
  const loadDesigns = useRpc(designLibraryListRpc);
  const cleanDesign = useRpc(designLibraryCleanRpc);
  const exportReport = useRpc(reportExportRpc);
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState<LibraryFilter>("all");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [exported, setExported] = useState<{ key: string; slug: string; url: string } | null>(null);
  const [pendingClean, setPendingClean] = useState<DesignLibraryEntryView | null>(null);
  const [review, setReview] = useState<DesignLibraryEntryView | null>(null);
  const [artboardIndex, setArtboardIndex] = useState(0);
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
  const needle = search.trim().toLowerCase();
  const visible = useMemo(() => designs.filter(design => {
    if (filter === "archived" && !design.archived) return false;
    if (!needle) return true;
    return [design.title, design.noteTitle ?? "", design.slug, design.key, design.description ?? ""].join(" ").toLowerCase().includes(needle);
  }), [designs, filter, needle]);
  const designId = (design: DesignLibraryEntryView) => `${design.key}/${design.slug}`;
  const refresh = () => void query.refetch();
  const reviewArtboards = review?.artboards ?? [];
  const reviewIndex = reviewArtboards.length ? Math.min(artboardIndex, reviewArtboards.length - 1) : 0;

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
      if (review && designId(review) === designId(design)) setReview(null);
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

  return <>
    <Modal title={t("designLibrary.title")} open={open} onOpenChange={value => { if (!value) onClose(); }}>
      <Modal.Content contentContainerStyle={{ padding: space.lg, gap: space.md }}>
        <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small, lineHeight: 19 }}>{t("designLibrary.subtitle")}</Text>
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.sm }}>
          <View style={{ flexGrow: 1, flexBasis: 200, minWidth: 160 }}>
            <SearchField theme={theme} value={search} onChangeText={setSearch} placeholder={t("designLibrary.searchPlaceholder")} accessibilityLabel={t("designLibrary.searchPlaceholder")} />
          </View>
          <Segmented theme={theme} size="sm" value={filter} onChange={setFilter} accessibilityLabel={t("designLibrary.filterLabel")}
            options={[
              { value: "all", label: t("designLibrary.filterAll"), count: designs.length },
              { value: "archived", label: t("designLibrary.filterArchived"), count: archivedCount },
            ]} />
          <IconButton theme={theme} icon="RefreshCw" label={t("designLibrary.refresh")} disabled={query.isFetching} onPress={refresh} />
        </View>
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
        {query.isPending ? <Skeleton theme={theme} rows={4} /> : visible.length === 0 ? <EmptyState theme={theme} icon="Library" tone="neutral"
          title={designs.length ? t("designLibrary.emptyFilteredTitle") : t("designLibrary.emptyTitle")}
          message={designs.length ? t("designLibrary.emptyFilteredMessage") : t("designLibrary.emptyMessage")} />
          : <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.md }}>
            {visible.map(design => {
              const id = designId(design);
              const exporting = busy === `export:${id}`, cleaning = busy === `clean:${id}`;
              return <View key={id} style={{ flexGrow: 1, flexBasis: 260, minWidth: 220, maxWidth: "100%", borderWidth: hairline, borderColor: colors.border, borderRadius: radius.lg,
                backgroundColor: design.archived ? colors.surface2 : colors.surface1, padding: space.md, gap: space.xs + 2 }}>
                <View style={{ flexDirection: "row", alignItems: "flex-start", gap: space.xs }}>
                  <Text numberOfLines={2} style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.body, fontWeight: "600", lineHeight: 20 }}>{design.title}</Text>
                  {statusChip(design.archived ? t("designLibrary.archivedTag") : t("designLibrary.activeTag"), design.archived ? "warning" : "success")}
                </View>
                {design.description ? <Text numberOfLines={2} style={{ color: colors.foregroundMuted, fontSize: fontSize.small, lineHeight: 18 }}>{design.description}</Text> : null}
                <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{design.noteTitle ?? t("designLibrary.noNote")}</Text>
                <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs + 2 }}>
                  <View style={{ borderRadius: radius.sm, backgroundColor: colors.surface2, paddingHorizontal: 6, paddingVertical: 1 }}>
                    <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{design.key}</Text>
                  </View>
                  <View style={{ borderRadius: radius.sm, backgroundColor: colors.surface2, paddingHorizontal: 6, paddingVertical: 1 }}>
                    <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{t("designLibrary.slugTag", { slug: design.slug })}</Text>
                  </View>
                  <View style={{ borderRadius: radius.sm, backgroundColor: colors.surface2, paddingHorizontal: 6, paddingVertical: 1 }}>
                    <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{t("designLibrary.artboardCount", { count: design.artboards.length })}</Text>
                  </View>
                </View>
                <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{design.commit
                  ? t("designLibrary.commitTime", { commit: design.commit.slice(0, 7), time: design.createdAt ? relativeTime(design.createdAt) : "" })
                  : t("designLibrary.noCommit")}</Text>
                <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs + 2, marginTop: space.xs }}>
                  <Button theme={theme} label={t("designLibrary.review")} icon="Presentation" size="sm" onPress={() => { setArtboardIndex(0); setReview(design); }} />
                  <Button theme={theme} label={exporting ? t("designLibrary.exporting") : t("designLibrary.exportHtml")} icon="FileDown" size="sm" busy={exporting} disabled={busy !== null} onPress={() => void runExport(design)} />
                  <Button theme={theme} label={cleaning ? t("designLibrary.cleaning") : t("designLibrary.clean")} icon="Trash2" size="sm" tone="danger" disabled={busy !== null} onPress={() => setPendingClean(design)} />
                </View>
              </View>;
            })}
          </View>}
        <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 17 }}>{t("designLibrary.retentionHint")}</Text>
      </Modal.Content>
    </Modal>
    <Modal title={review ? t("designLibrary.reviewTitle", { title: review.title }) : t("designLibrary.review")} open={review !== null} onOpenChange={value => { if (!value) setReview(null); }}>
      <Modal.Content contentContainerStyle={{ padding: space.lg, gap: space.md }}>
        {review ? <>
          <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{`${review.key}/${review.slug}`}</Text>
          {review.description ? <Text style={{ color: colors.foreground, fontSize: fontSize.small, lineHeight: 20 }}>{review.description}</Text> : null}
          {reviewArtboards.length ? <>
            <View style={{ borderWidth: hairline, borderColor: colors.border, borderRadius: radius.lg, backgroundColor: colors.surface1, padding: space.lg, gap: space.sm, minHeight: 160, justifyContent: "center" }}>
              <Text style={{ color: colors.accent, fontSize: fontSize.meta, fontWeight: "600" }}>{t("slides.progress", { current: reviewIndex + 1, total: reviewArtboards.length })}</Text>
              <Text style={{ color: colors.foreground, fontSize: fontSize.heading, fontWeight: "700" }}>{reviewArtboards[reviewIndex]}</Text>
              <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{t("designLibrary.reviewHint")}</Text>
            </View>
            <View style={{ flexDirection: "row", gap: space.sm, flexWrap: "wrap" }}>
              <Button theme={theme} label={t("slides.prev")} icon="ChevronLeft" size="sm" disabled={reviewIndex <= 0} onPress={() => setArtboardIndex(Math.max(0, reviewIndex - 1))} />
              <Button theme={theme} label={t("slides.next")} icon="ChevronRight" size="sm" disabled={reviewIndex >= reviewArtboards.length - 1} onPress={() => setArtboardIndex(Math.min(reviewArtboards.length - 1, reviewIndex + 1))} />
            </View>
            <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{t("designLibrary.reviewArtboardsHint")}</Text>
          </> : <EmptyState theme={theme} icon="Presentation" tone="neutral" title={t("designLibrary.noArtboards")} message={t("designLibrary.noArtboardsMessage")} />}
          <View style={{ flexDirection: "row", gap: space.sm, flexWrap: "wrap" }}>
            <Button theme={theme} label={t("designLibrary.exportHtml")} icon="FileDown" size="sm" busy={busy === `export:${designId(review)}`} disabled={busy !== null} onPress={() => void runExport(review)} />
            <Button theme={theme} label={t("designLibrary.close")} size="sm" variant="ghost" onPress={() => setReview(null)} />
          </View>
        </> : null}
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
  </>;
}
