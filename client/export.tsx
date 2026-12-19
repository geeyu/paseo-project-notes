import { t } from "../shared/text";
import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { Modal, ScrollView, copyText, useToast } from "@getpaseo/plugin/client/react-native";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Linking, Platform, Text, View } from "react-native";
import { toReportExportRpcInput, type ExportRecord, type ReportExportResult } from "../shared/report";
import { reportExportRpc, reportListRpc, reportStopRpc } from "../shared/report-rpc";
import { Banner, Button, EmptyState, Segmented, Skeleton, fontSize, hairline, radius, space, toneColor } from "./kit";

type ShareMode = "lan" | "static";
const SHARE_MODES: readonly ShareMode[] = ["lan", "static"];

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

/** Cross-machine links reuse the host the board itself is served from; loopback and native keep the LAN address. */
export function displayShareUrl(rawUrl: string): string {
  if (Platform?.OS !== "web") return rawUrl;
  const hostname = globalThis.location?.hostname;
  if (!hostname || hostname === "localhost" || hostname === "127.0.0.1") return rawUrl;
  try {
    const url = new URL(rawUrl);
    if (url.protocol !== "http:" && url.protocol !== "https:") return rawUrl;
    url.hostname = hostname;
    return url.toString();
  } catch {
    return rawUrl;
  }
}

/** Share manager: active LAN shares in the global entry, or one design's share card. */
export function ExportPanel({ theme, open, onClose, singleDesign = null }: { theme: PluginTheme; open: boolean; onClose(): void; singleDesign?: { key: string; slug: string; title: string } | null }) {
  const { colors } = theme;
  const toast = useToast();
  const queryClient = useQueryClient();
  const exportReport = useRpc(reportExportRpc);
  const listReports = useRpc(reportListRpc);
  const stopReport = useRpc(reportStopRpc);
  const single = singleDesign;
  const [mode, setMode] = useState<ShareMode>("lan");
  const [busy, setBusy] = useState(false);
  const [stopBusy, setStopBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [created, setCreated] = useState<ReportExportResult | null>(null);
  useEffect(() => {
    if (!open) return;
    setError(null);
    setCreated(null);
    setMode("lan");
    setBusy(false);
    setStopBusy(null);
  }, [open, single?.key, single?.slug]);
  const reportsQuery = useQuery({
    queryKey: ["project-notes", "report", "exports"],
    enabled: open,
    retry: false,
    staleTime: 10_000,
    refetchOnWindowFocus: false,
    queryFn: () => listReports({}),
  });
  const records = reportsQuery.data?.exports ?? [];
  const serving = records.filter(record => record.status === "serving");
  const matchesSingle = (record: ExportRecord) => single !== null && record.scope === "design" && record.designSlug === single.slug && (record.designKey ? record.designKey === single.key : true);
  const runningSingle = single ? serving.find(matchesSingle) : undefined;
  const currentSingle = runningSingle ?? (single && created && (created.status === "serving" || created.url.startsWith("file://")) ? created : null);
  const refreshRecords = () => void queryClient.invalidateQueries({ queryKey: ["project-notes", "report", "exports"] });

  const submit = async () => {
    if (!single || busy) return;
    setBusy(true);
    setError(null);
    try {
      const result = await exportReport(toReportExportRpcInput({ scope: { kind: "design", key: single.key, slug: single.slug }, mode }));
      setCreated(result);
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
      setCreated(current => current && current.id === id ? null : current);
      toast.show(t("reportExport.stopDone"), { variant: "success" });
    } catch (failure) {
      setError(errorMessage(failure, t("reportExport.stopFailed")));
    } finally {
      setStopBusy(null);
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

  const shareActions = (url: string, id: string, canStop: boolean) => <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.sm }}>
    <Button theme={theme} label={t("reportExport.copy")} icon="Copy" size="sm" onPress={() => { void copyText(url); toast.show(t("reportExport.copied"), { variant: "success" }); }} />
    <Button theme={theme} label={t("reportExport.openInBrowser")} icon="ExternalLink" size="sm" onPress={() => void openInBrowser(url)} />
    {canStop ? <Button theme={theme} label={stopBusy === id ? t("reportExport.stopping") : t("reportExport.stop")} icon="Square" size="sm" tone="danger"
      busy={stopBusy === id} disabled={stopBusy !== null} onPress={() => void stopOne(id)} /> : null}
  </View>;

  const livePill = <View style={{ paddingHorizontal: 8, paddingVertical: 2, borderRadius: radius.full, backgroundColor: toneColor(theme, "success", "soft"), borderWidth: hairline, borderColor: toneColor(theme, "success", "line") }}>
    <Text style={{ color: toneColor(theme, "success", "mark"), fontSize: fontSize.meta, fontWeight: "600" }}>{t("reportExport.statusServing")}</Text>
  </View>;

  const currentUrl = currentSingle?.url;
  const currentDisplayUrl = currentUrl ? displayShareUrl(currentUrl) : null;
  const singleBody = single ? <>
    <View style={{ gap: space.xs, borderWidth: hairline, borderColor: colors.border, borderRadius: radius.lg, backgroundColor: colors.surface1, padding: space.md }}>
      <View style={{ flexDirection: "row", alignItems: "flex-start", gap: space.sm }}>
        <Text numberOfLines={2} style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.body, fontWeight: "700" }}>{single.title || single.slug}</Text>
        {currentSingle && currentDisplayUrl && !currentUrl?.startsWith("file://") ? livePill : null}
      </View>
      <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 17 }}>{t("reportExport.privacyHint")}</Text>
    </View>
    {currentSingle && currentDisplayUrl ? <View style={{ borderWidth: hairline, borderColor: toneColor(theme, "success", "line"), backgroundColor: toneColor(theme, "success", "soft"), borderRadius: radius.lg, padding: space.md, gap: space.sm }}>
      <Text selectable style={{ color: colors.foreground, fontSize: fontSize.small }}>{currentDisplayUrl}</Text>
      {shareActions(currentDisplayUrl, currentSingle.id, currentSingle.status === "serving")}
      {currentUrl?.startsWith("file://") ? <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 17 }}>{t("reportExport.resultOfflineHint")}</Text> : null}
    </View> : <>
      <View style={{ gap: space.xs }}>
        <Text style={{ color: colors.foreground, fontSize: fontSize.small, fontWeight: "600" }}>{t("reportExport.modeLabel")}</Text>
        <Segmented theme={theme} value={mode} accessibilityLabel={t("reportExport.modeLabel")}
          options={SHARE_MODES.map(value => ({ value, label: value === "lan" ? t("reportExport.singleModeLan") : t("reportExport.singleModeStatic") }))} onChange={setMode} />
        <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 17 }}>{mode === "lan" ? t("reportExport.modeLanHint") : t("reportExport.modeStaticHint")}</Text>
      </View>
      <Button theme={theme} label={busy ? t("reportExport.exporting") : mode === "lan" ? t("reportExport.submitLan") : t("reportExport.singleSubmitStatic")}
        icon={mode === "lan" ? "Share2" : "FolderInput"} variant="primary" grow busy={busy} disabled={busy} onPress={() => void submit()} />
    </>}
  </> : null;

  const activeBody = reportsQuery.isPending ? <Skeleton theme={theme} rows={3} />
    : reportsQuery.isError ? <Banner theme={theme} tone="danger" message={t("reportExport.listFailed", { message: errorMessage(reportsQuery.error, "") })}
      action={{ label: t("reportExport.retry"), onPress: () => void reportsQuery.refetch() }} />
      : serving.length === 0 ? <EmptyState theme={theme} icon="Share2" tone="neutral" title={t("reportExport.emptyTitle")} message={t("reportExport.emptyMessage")} />
        : <>
          <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "600" }}>{t("reportExport.activeCount", { count: serving.length })}</Text>
          {serving.map(record => {
            const url = record.url ? displayShareUrl(record.url) : "";
            return <View key={record.id} style={{ borderWidth: hairline, borderColor: colors.border, borderRadius: radius.md, backgroundColor: colors.surface1, padding: space.md, gap: space.sm }}>
              <View style={{ flexDirection: "row", alignItems: "flex-start", gap: space.sm }}>
                <Text numberOfLines={2} style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.body, fontWeight: "700" }}>{record.title}</Text>
                {livePill}
              </View>
              {url ? <Text selectable style={{ color: colors.accent, fontSize: fontSize.meta, flexShrink: 1 }}>{url}</Text> : null}
              {url ? shareActions(url, record.id, true) : null}
            </View>;
          })}
          <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, textAlign: "center", lineHeight: 17 }}>{t("reportExport.footerHint")}</Text>
        </>;

  return <Modal title={single ? t("reportExport.singleTitle") : t("reportExport.title")} open={open} onOpenChange={value => { if (!value) onClose(); }}>
    <Modal.Content scrollable={false} contentContainerStyle={{ padding: 0, gap: 0 }}>
      <View style={{ flex: 1, minHeight: 0 }}>
        {error ? <View style={{ paddingHorizontal: space.lg, paddingTop: space.lg }}><Banner theme={theme} tone="danger" message={error} onDismiss={() => setError(null)} /></View> : null}
        <ScrollView style={{ flex: 1, minHeight: 0 }} keyboardShouldPersistTaps="handled" contentContainerStyle={{ padding: space.lg, gap: space.md }}>
          {single ? singleBody : activeBody}
        </ScrollView>
      </View>
    </Modal.Content>
  </Modal>;
}
