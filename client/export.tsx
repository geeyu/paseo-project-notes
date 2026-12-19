import { t } from "../shared/text";
import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon, Modal, ScrollView, copyText, useToast } from "@getpaseo/plugin/client/react-native";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { Linking, Platform, Pressable, Text, View } from "react-native";
import {
  precheckReportExport, toReportExportRpcInput,
  type ExportRecord, type ReportExportResult, type ReportExportScopeInput,
} from "../shared/report";
import { designLibraryListRpc, reportExportRpc, reportListRpc, reportStopRpc } from "../shared/report-rpc";
import { Banner, Button, Chip, EmptyState, IconButton, InlineInput, SearchField, Segmented, Skeleton, fontSize, hairline, radius, space, toneColor } from "./kit";

type ScopeKind = "board" | "design";
type IncludeKey = "notes" | "designs" | "comments";
type ShareMode = "lan" | "static";

const INCLUDE_KEYS: readonly IncludeKey[] = ["notes", "designs", "comments"];
const SHARE_MODES: readonly ShareMode[] = ["lan", "static"];

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

/** Export & share panel: a focused single-design share, or the full board export and recent share manager. */
export function ExportPanel({ theme, open, onClose, singleDesign = null }: { theme: PluginTheme; open: boolean; onClose(): void; singleDesign?: { key: string; slug: string; title: string } | null }) {
  const { colors } = theme;
  const toast = useToast();
  const queryClient = useQueryClient();
  const exportReport = useRpc(reportExportRpc);
  const listReports = useRpc(reportListRpc);
  const stopReport = useRpc(reportStopRpc);
  const loadDesigns = useRpc(designLibraryListRpc);
  const [scopeKind, setScopeKind] = useState<ScopeKind>("board");
  const [selectedDesign, setSelectedDesign] = useState<{ key: string; slug: string } | null>(null);
  const [designQuery, setDesignQuery] = useState("");
  const [include, setInclude] = useState<Record<IncludeKey, boolean>>({ notes: true, designs: true, comments: true });
  const [title, setTitle] = useState("");
  const [mode, setMode] = useState<ShareMode>("lan");
  const [busy, setBusy] = useState(false);
  const [stopBusy, setStopBusy] = useState<string | null>(null);
  const [reexportBusy, setReexportBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<ReportExportResult | null>(null);
  const single = singleDesign;
  useEffect(() => {
    if (!open) return;
    setError(null);
    setResult(null);
    setTitle("");
    if (singleDesign) {
      setScopeKind("design");
      setSelectedDesign({ key: singleDesign.key, slug: singleDesign.slug });
    } else {
      setScopeKind("board");
      setSelectedDesign(null);
      setDesignQuery("");
    }
  }, [open, singleDesign?.key, singleDesign?.slug]);
  const reportsQuery = useQuery({
    queryKey: ["project-notes", "report", "exports"],
    enabled: open && !single,
    retry: false,
    staleTime: 10_000,
    refetchOnWindowFocus: false,
    queryFn: () => listReports({}),
  });
  const designsQuery = useQuery({
    queryKey: ["project-notes", "design-library", "list"],
    enabled: open && !single && scopeKind === "design",
    retry: false,
    staleTime: 15_000,
    refetchOnWindowFocus: false,
    queryFn: () => loadDesigns({}),
  });
  const designs = designsQuery.data?.designs ?? [];
  const realDesigns = useMemo(() => designs.filter(design => design.kind !== "report" && design.key !== "reports"), [designs]);
  const filteredDesigns = useMemo(() => {
    const needle = designQuery.trim().toLowerCase();
    return needle ? realDesigns.filter(design => design.title.toLowerCase().includes(needle) || design.key.toLowerCase().includes(needle) || design.slug.toLowerCase().includes(needle)) : realDesigns;
  }, [realDesigns, designQuery]);
  const records = reportsQuery.data?.exports ?? [];
  const scopeInput: ReportExportScopeInput = useMemo(() => single
    ? { kind: "design", key: single.key, slug: single.slug }
    : scopeKind === "design"
      ? { kind: "design", ...(selectedDesign ? { key: selectedDesign.key, slug: selectedDesign.slug } : {}) }
      : { kind: "board" }, [single, scopeKind, selectedDesign]);
  const precheck = useMemo(() => precheckReportExport({ scope: scopeInput, title, include, confirmed: true }), [scopeInput, title, include]);
  const reasonText = precheck.ok ? null
    : precheck.code === "missing-design" ? t("reportExport.reasonMissingDesign")
      : t("reportExport.reasonNoContent");
  const scopeLabel = (kind: string) => kind === "design" ? t("reportExport.scopeDesignLabel")
    : kind === "pool" ? t("reportExport.scopePoolLabel")
      : kind === "tasks" ? t("reportExport.scopeTasksLabel")
        : t("reportExport.scopeBoardLabel");
  const statusLabel = (status: ExportRecord["status"]) => status === "serving" ? t("reportExport.statusServing") : status === "stopped" ? t("reportExport.statusStopped") : t("reportExport.statusExported");
  const statusTone = (status: ExportRecord["status"]): "success" | "neutral" | "warning" => status === "serving" ? "success" : status === "stopped" ? "neutral" : "warning";

  const toggleInclude = (key: IncludeKey) => setInclude(current => ({ ...current, [key]: !current[key] }));
  const refreshRecords = () => void queryClient.invalidateQueries({ queryKey: ["project-notes", "report", "exports"] });

  const submit = async () => {
    if (!precheck.ok || busy) return;
    setBusy(true);
    setError(null);
    try {
      const created = await exportReport(toReportExportRpcInput({ scope: scopeInput, title, include, mode }));
      setResult(created);
      refreshRecords();
      toast.show(t("reportExport.doneToast"), { variant: "success" });
    } catch (failure) {
      setError(errorMessage(failure, t("reportExport.failed")));
    } finally {
      setBusy(false);
    }
  };

  const stopOne = async (id: string) => {
    if (stopBusy) return;
    setStopBusy(id);
    setError(null);
    try {
      const stopped = await stopReport({ id });
      queryClient.setQueryData<{ exports: ExportRecord[] }>(["project-notes", "report", "exports"], current => current
        ? { exports: current.exports.map(record => record.id === id ? { ...record, status: stopped.status } : record) }
        : current);
      setResult(current => current && current.id === id ? { ...current, status: stopped.status } : current);
      refreshRecords();
      toast.show(t("reportExport.stopDone"), { variant: "success" });
    } catch (failure) {
      setError(errorMessage(failure, t("reportExport.stopFailed")));
    } finally {
      setStopBusy(null);
    }
  };

  const scopeFromRecord = (record: ExportRecord): ReportExportScopeInput | null => {
    if (record.scope === "design") {
      if (!record.designSlug) return null;
      return { kind: "design", ...(record.designKey ? { key: record.designKey } : {}), slug: record.designSlug };
    }
    if (record.scope === "tasks") return record.itemIds?.length ? { kind: "tasks", itemIds: record.itemIds } : null;
    if (record.scope === "pool") return { kind: "pool" };
    return { kind: "board" };
  };

  const reexport = async (record: ExportRecord) => {
    if (reexportBusy || busy) return;
    const scope = scopeFromRecord(record);
    if (!scope) { setError(t("reportExport.reexportMissing")); return; }
    setReexportBusy(record.id);
    setError(null);
    try {
      const created = await exportReport(toReportExportRpcInput({ scope, title: record.title, include: record.include ?? include, mode }));
      setResult(created);
      refreshRecords();
      toast.show(t("reportExport.doneToast"), { variant: "success" });
    } catch (failure) {
      setError(errorMessage(failure, t("reportExport.reexportFailed")));
    } finally {
      setReexportBusy(null);
    }
  };

  const openInBrowser = async (url: string) => {
    if (Platform?.OS === "web") {
      if (typeof window !== "undefined") window.open(url, "_blank", "noopener,noreferrer");
      return;
    }
    try {
      await Linking.openURL(url);
    } catch (failure) {
      toast.show(t("launchUi.openFailed", { error: errorMessage(failure, "") }), { variant: "error" });
    }
  };

  const scopeOptions: readonly { value: ScopeKind; label: string }[] = [
    { value: "board", label: t("reportExport.scopeBoardLabel") },
    { value: "design", label: t("reportExport.scopeDesign") },
  ];
  const includeLabels: Record<IncludeKey, string> = {
    notes: t("reportExport.includeNotes"),
    designs: t("reportExport.includeDesigns"),
    comments: t("reportExport.includeComments"),
  };
  const modeOptions: Record<ShareMode, { label: string; hint: string }> = {
    lan: { label: single ? t("reportExport.singleModeLan") : t("reportExport.modeLan"), hint: t("reportExport.modeLanHint") },
    static: { label: single ? t("reportExport.singleModeStatic") : t("reportExport.modeStatic"), hint: t("reportExport.modeStaticHint") },
  };
  const resultIsStatic = result?.url.startsWith("file://") ?? false;
  const sectionTitle = (label: string) => <Text style={{ color: colors.foreground, fontSize: fontSize.small, fontWeight: "600" }}>{label}</Text>;
  const submitLabel = busy ? t("reportExport.exporting") : mode === "lan" ? t("reportExport.submitLan") : single ? t("reportExport.singleSubmitStatic") : t("reportExport.submitStatic");
  const resultView = result ? <View style={{ borderWidth: hairline, borderColor: toneColor(theme, "success", "line"), backgroundColor: toneColor(theme, "success", "soft"), borderRadius: radius.lg, padding: space.md, gap: space.xs }}>
    <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs, flexWrap: "wrap" }}>
      <Text style={{ color: toneColor(theme, "success", "mark"), fontSize: fontSize.small, fontWeight: "600" }}>{t("reportExport.resultTitle")}</Text>
      <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{resultIsStatic
        ? t("reportExport.resultStaticMeta", { time: result.snapshotAt.slice(0, 16).replace("T", " ") })
        : t("reportExport.resultMeta", { host: result.host, port: result.port, time: result.snapshotAt.slice(0, 16).replace("T", " ") })}</Text>
    </View>
    <Text selectable style={{ color: colors.foreground, fontSize: fontSize.small }}>{result.url}</Text>
    <View style={{ flexDirection: "row", gap: space.sm, flexWrap: "wrap", marginTop: space.xs }}>
      <Button theme={theme} label={t("reportExport.copy")} icon="Copy" size="sm" onPress={() => { void copyText(result.url); toast.show(t("reportExport.copied"), { variant: "success" }); }} />
      <Button theme={theme} label={t("reportExport.openInBrowser")} icon="ExternalLink" size="sm" onPress={() => void openInBrowser(result.url)} />
      {result.status !== "stopped" ? <Button theme={theme} label={stopBusy === result.id ? t("reportExport.stopping") : t("reportExport.stop")} icon="Square" size="sm"
        busy={stopBusy === result.id} disabled={stopBusy !== null} onPress={() => void stopOne(result.id)} /> : null}
    </View>
    {resultIsStatic ? <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 17 }}>{t("reportExport.resultOfflineHint")}</Text> : null}
  </View> : null;

  return <Modal title={single ? t("reportExport.singleTitle") : t("reportExport.title")} open={open} onOpenChange={value => { if (!value) onClose(); }}>
    <Modal.Content scrollable={false} contentContainerStyle={{ padding: 0, gap: 0 }}>
      <View style={{ flex: 1, minHeight: 0 }}>
        {error ? <View style={{ paddingHorizontal: space.lg, paddingTop: space.lg }}><Banner theme={theme} tone="danger" message={error} onDismiss={() => setError(null)} /></View> : null}
        <ScrollView style={{ flex: 1, minHeight: 0 }} keyboardShouldPersistTaps="handled" contentContainerStyle={{ padding: space.lg, gap: space.md }}>
      {single ? <>
        <View style={{ gap: space.xs, borderWidth: hairline, borderColor: colors.border, borderRadius: radius.lg, backgroundColor: colors.surface1, padding: space.md }}>
          <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: fontSize.body, fontWeight: "600" }}>{single.title || single.slug}</Text>
          <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 17 }}>{t("reportExport.privacyHint")}</Text>
        </View>

        <View style={{ gap: space.xs }}>
          {sectionTitle(t("reportExport.modeLabel"))}
          <Segmented theme={theme} value={mode} accessibilityLabel={t("reportExport.modeLabel")}
            options={SHARE_MODES.map(value => ({ value, label: modeOptions[value].label }))} onChange={setMode} />
          <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 17 }}>{modeOptions[mode].hint}</Text>
        </View>

        <View style={{ gap: space.xs }}>
          <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.sm }}>
            <Button theme={theme} label={submitLabel} grow icon={mode === "lan" ? "Share2" : "FolderInput"} variant="primary" busy={busy} disabled={!precheck.ok || busy} onPress={() => void submit()} />
            {reasonText ? <Text style={{ flexShrink: 1, minWidth: 0, color: toneColor(theme, "warning", "text"), fontSize: fontSize.meta, lineHeight: 17 }}>{reasonText}</Text> : null}
          </View>
        </View>

        {resultView}
      </> : <>
        <View style={{ gap: space.xs }}>
          {sectionTitle(t("reportExport.scopeLabel"))}
          <Segmented theme={theme} value={scopeKind} accessibilityLabel={t("reportExport.scopeLabel")} options={scopeOptions}
            onChange={value => { setScopeKind(value); if (value !== "design") setSelectedDesign(null); }} />
        </View>

        {scopeKind === "design" ? <View style={{ gap: space.xs }}>
          {sectionTitle(t("reportExport.designPickerLabel"))}
          {designsQuery.isPending ? <Skeleton theme={theme} rows={2} /> : designsQuery.isError ? <Banner theme={theme} tone="danger"
            message={t("reportExport.designLoadFailed", { message: errorMessage(designsQuery.error, "") })}
            action={{ label: t("reportExport.retry"), onPress: () => void designsQuery.refetch() }} />
            : realDesigns.length === 0 ? <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{t("reportExport.designPickerEmpty")}</Text>
              : <>
                <SearchField theme={theme} value={designQuery} onChangeText={setDesignQuery} placeholder={t("designLibrary.searchPlaceholder")} accessibilityLabel={t("designLibrary.searchPlaceholder")} />
                {filteredDesigns.length === 0 ? <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{t("designLibrary.emptyFilteredTitle")}</Text>
                  : <ScrollView nestedScrollEnabled keyboardShouldPersistTaps="handled" style={{ maxHeight: 220 }} contentContainerStyle={{ gap: 6 }}>
                    {filteredDesigns.map(design => {
                      const selected = selectedDesign?.key === design.key && selectedDesign.slug === design.slug;
                      return <Pressable key={`${design.key}/${design.slug}`} accessibilityRole="button" accessibilityLabel={design.title} accessibilityState={{ selected }} aria-selected={selected}
                        onPress={() => setSelectedDesign({ key: design.key, slug: design.slug })}
                        style={{ flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: 40, paddingHorizontal: space.md, borderRadius: radius.md, borderWidth: hairline,
                          borderColor: selected ? colors.accent : colors.border, backgroundColor: selected ? colors.surface2 : colors.surface1 }}>
                        <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.small, fontWeight: selected ? "600" : "400" }}>{design.title}</Text>
                        {selected ? <Icon name="Check" size={14} color={colors.accent} /> : null}
                      </Pressable>;
                    })}
                  </ScrollView>}
              </>}
        </View> : <View style={{ gap: space.xs }}>
          {sectionTitle(t("reportExport.includeLabel"))}
          <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
            {INCLUDE_KEYS.map(key => <Chip key={key} theme={theme} label={includeLabels[key]} selected={include[key]} onPress={() => toggleInclude(key)} />)}
          </View>
        </View>}

        <View style={{ gap: space.xs }}>
          {sectionTitle(t("reportExport.modeLabel"))}
          <Segmented theme={theme} value={mode} accessibilityLabel={t("reportExport.modeLabel")}
            options={SHARE_MODES.map(value => ({ value, label: modeOptions[value].label }))} onChange={setMode} />
          <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 17 }}>{modeOptions[mode].hint}</Text>
        </View>

        <View style={{ gap: space.xs }}>
          {sectionTitle(t("reportExport.titleLabel"))}
          <InlineInput theme={theme} value={title} onChangeText={setTitle} placeholder={t("reportExport.titlePlaceholder")} accessibilityLabel={t("reportExport.titleLabel")}
            maxLength={200} minHeight={36} style={{ backgroundColor: colors.surface1 }} />
        </View>

        <View style={{ gap: space.xs }}>
          <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.sm }}>
            <Button theme={theme} label={submitLabel}
              icon={mode === "lan" ? "Share2" : "FolderInput"} variant="primary" busy={busy} disabled={!precheck.ok || busy} onPress={() => void submit()} />
            {reasonText ? <Text style={{ flexShrink: 1, minWidth: 0, color: toneColor(theme, "warning", "text"), fontSize: fontSize.meta, lineHeight: 17 }}>{reasonText}</Text> : null}
          </View>
          <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 17 }}>{t("reportExport.privacyHint")}</Text>
        </View>

        {resultView}

        <View style={{ gap: space.xs, borderTopWidth: hairline, borderTopColor: colors.border, paddingTop: space.sm }}>
          {sectionTitle(t("reportExport.recentTitle"))}
          {reportsQuery.isPending ? <Skeleton theme={theme} rows={2} /> : reportsQuery.isError ? <Banner theme={theme} tone="danger"
            message={t("reportExport.recentFailed", { message: errorMessage(reportsQuery.error, "") })}
            action={{ label: t("reportExport.retry"), onPress: () => void reportsQuery.refetch() }} />
            : records.length === 0 ? <EmptyState theme={theme} icon="Share2" tone="neutral" title={t("reportExport.recentEmptyTitle")} message={t("reportExport.recentEmptyMessage")} />
              : records.map(record => {
                const tone = statusTone(record.status);
                return <View key={record.id} style={{ borderWidth: hairline, borderColor: colors.border, borderRadius: radius.lg, backgroundColor: colors.surface1, padding: space.sm, gap: space.xs }}>
                  <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs + 2, flexWrap: "wrap" }}>
                    <Text numberOfLines={1} style={{ flexShrink: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.small, fontWeight: "500" }}>{record.title}</Text>
                    <View style={{ borderRadius: radius.full, paddingHorizontal: 7, paddingVertical: 1, borderWidth: hairline,
                      borderColor: toneColor(theme, tone, "line"), backgroundColor: toneColor(theme, tone, "soft") }}>
                      <Text style={{ color: toneColor(theme, tone, "mark"), fontSize: fontSize.meta, fontWeight: "600" }}>{statusLabel(record.status)}</Text>
                    </View>
                  </View>
                  <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{t("reportExport.recentMeta", { scope: scopeLabel(record.scope), time: record.snapshotAt.slice(0, 16).replace("T", " ") })}</Text>
                  {record.url ? <Text selectable numberOfLines={2} style={{ color: colors.accent, fontSize: fontSize.meta }}>{record.url}</Text> : null}
                  <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs + 2, flexWrap: "wrap" }}>
                    {record.url ? <IconButton theme={theme} icon="Copy" size="sm" label={t("reportExport.copy")} onPress={() => { void copyText(record.url!); toast.show(t("reportExport.copied"), { variant: "success" }); }} /> : null}
                    {record.status !== "stopped" ? <Button theme={theme} label={stopBusy === record.id ? t("reportExport.stopping") : t("reportExport.stop")} icon="Square" size="sm"
                      busy={stopBusy === record.id} disabled={stopBusy !== null} onPress={() => void stopOne(record.id)} /> : null}
                    <Button theme={theme} label={reexportBusy === record.id ? t("reportExport.reexporting") : t("reportExport.reexport")} icon="RefreshCw" size="sm"
                      busy={reexportBusy === record.id} disabled={reexportBusy !== null || busy} onPress={() => void reexport(record)} />
                  </View>
                </View>;
              })}
        </View>
      </>}
        </ScrollView>
      </View>
    </Modal.Content>
  </Modal>;
}
