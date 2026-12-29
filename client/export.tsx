import { t } from "../shared/text";
import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon, Modal, ScrollView, copyText, useToast } from "@getpaseo/plugin/client/ui";
import { openExternalLink } from "./open-url";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Platform, Pressable, Text, View, useWindowDimensions } from "react-native";
import {
  defaultShareHostConfig, formatShareUrl, isShareHostUsable, toReportExportRpcInput,
  type ExportRecord, type ReportExportResult, type ShareHostCandidate, type ShareHostConfig,
} from "../shared/report-schema";
import { reportExportRpc, reportListRpc, reportShareConfigRpc, reportStopRpc } from "../shared/report-rpc";
import { Badge, Banner, Button, Chip, EmptyState, InlineInput, Segmented, Skeleton, cardElevation, control, errorMessage, fontSize, hairline, hoverable, iconSize, radius, space, toneColor } from "./kit";
import { queryKeys } from "./queries/keys";

type ShareMode = "lan" | "static";
const SHARE_MODES: readonly ShareMode[] = ["lan", "static"];
type ReportListData = { exports: ExportRecord[]; shareConfig: ShareHostConfig; hostCandidates: ShareHostCandidate[]; hubBindHost?: string | null };

/**
 * Share links reuse the configured address mode. The legacy single-arg form still rewrites a remote web host,
 * but never an internal hostname such as `app` or `file`.
 */
export function displayShareUrl(rawUrl: string, config?: ShareHostConfig, candidates: readonly ShareHostCandidate[] = []): string {
  if (config) return formatShareUrl(rawUrl, config, candidates);
  if (Platform?.OS !== "web") return rawUrl;
  const hostname = globalThis.location?.hostname;
  if (!hostname || hostname === "localhost" || hostname === "127.0.0.1" || !isShareHostUsable(hostname)) return rawUrl;
  try {
    const url = new URL(rawUrl);
    if (url.protocol !== "http:" && url.protocol !== "https:") return rawUrl;
    url.hostname = hostname;
    return url.toString();
  } catch {
    return rawUrl;
  }
}

/** Copies a share link via Paseo's clipboard helper with a Web Clipboard API fallback. */
export async function copyShareUrl(url: string): Promise<boolean> {
  if (!url) return false;
  try {
    if (typeof copyText === "function") {
      await copyText(url);
      return true;
    }
  } catch { /* fall through to web clipboard */ }
  try {
    const clipboard = typeof navigator !== "undefined" ? navigator.clipboard : undefined;
    if (clipboard?.writeText) {
      await clipboard.writeText(url);
      return true;
    }
  } catch { /* clipboard unavailable */ }
  return false;
}

type ExportPanelProps = { theme: PluginTheme; hostId?: string; compact?: boolean; open: boolean; onClose(): void; singleDesign?: { key: string; slug: string; title: string } | null };

/** Share manager: active LAN shares in the global entry, or one design's share card. */
export function ExportPanel(props: ExportPanelProps) {
  if (!props.open) return null;
  return <ExportPanelContent {...props} />;
}

function ExportPanelContent({ theme, hostId = "default", compact = false, open, onClose, singleDesign = null }: ExportPanelProps) {
  const { colors } = theme;
  const resolvedHostId = hostId || "default";
  const exportsQueryKey = queryKeys.reportExports(resolvedHostId);
  const { height: windowHeight } = useWindowDimensions();
  const toast = useToast();
  const queryClient = useQueryClient();
  const exportReport = useRpc(reportExportRpc);
  const listReports = useRpc(reportListRpc);
  const stopReport = useRpc(reportStopRpc);
  const saveShareConfigRpc = useRpc(reportShareConfigRpc);
  const single = singleDesign;
  const [mode, setMode] = useState<ShareMode>("lan");
  const [busy, setBusy] = useState(false);
  const [stopBusy, setStopBusy] = useState<string | null>(null);
  const [savingConfig, setSavingConfig] = useState(false);
  const [showCustom, setShowCustom] = useState(false);
  const [showAddressConfig, setShowAddressConfig] = useState(false);
  const [customDraft, setCustomDraft] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [created, setCreated] = useState<ReportExportResult | null>(null);
  const [offlineResult, setOfflineResult] = useState<ReportExportResult | null>(null);
  useEffect(() => {
    if (!open) return;
    setError(null);
    setCreated(null);
    setOfflineResult(null);
    setMode("lan");
    setBusy(false);
    setStopBusy(null);
    setShowCustom(false);
    setShowAddressConfig(false);
    setCustomDraft("");
  }, [open, single?.key, single?.slug]);
  const reportsQuery = useQuery({
    queryKey: exportsQueryKey,
    enabled: open,
    retry: false,
    staleTime: 10_000,
    refetchOnWindowFocus: false,
    queryFn: () => listReports({}),
  });
  const records = reportsQuery.data?.exports ?? [];
  const shareConfig = reportsQuery.data?.shareConfig ?? defaultShareHostConfig();
  const hostCandidates = reportsQuery.data?.hostCandidates ?? [];
  useEffect(() => {
    if (!open || !reportsQuery.data) return;
    setCustomDraft(reportsQuery.data.shareConfig.customOrigin ?? "");
    if (reportsQuery.data.shareConfig.mode === "custom") setShowCustom(true);
  }, [open, reportsQuery.data?.shareConfig.mode, reportsQuery.data?.shareConfig.customOrigin]);
  const serving = records.filter(record => record.status === "serving");
  const matchesSingle = (record: ExportRecord) => single !== null && record.scope === "design" && record.designSlug === single.slug && (record.designKey ? record.designKey === single.key : true);
  const runningSingle = single ? [...serving].reverse().find(matchesSingle) : undefined;
  const currentSingle = runningSingle ?? (single && created && (created.status === "serving" || created.url.startsWith("file://")) ? created : null);
  const refreshRecords = () => void queryClient.invalidateQueries({ queryKey: exportsQueryKey });
  const formatForPanel = (rawUrl: string | undefined | null) => rawUrl ? displayShareUrl(rawUrl, shareConfig, hostCandidates) : "";

  const persistShareConfig = async (next: ShareHostConfig) => {
    if (savingConfig) return;
    setSavingConfig(true);
    setError(null);
    try {
      const origin = next.customOrigin?.trim();
      const saved = await saveShareConfigRpc({
        mode: next.mode,
        ...(origin ? { customOrigin: origin } : {}),
        ...(next.allowAllInterfaces !== undefined ? { allowAllInterfaces: next.allowAllInterfaces } : {}),
      });
      queryClient.setQueryData<ReportListData>(exportsQueryKey, current => {
        if (!current) return current;
        const nextBind = current.hubBindHost === null || current.hubBindHost === undefined
          ? current.hubBindHost
          : saved.mode === "local"
            ? "127.0.0.1"
            : saved.allowAllInterfaces
              ? "0.0.0.0"
              : (current.hostCandidates.find(c => c.kind === "lan")?.address ?? current.hubBindHost);
        return { ...current, shareConfig: saved, ...(nextBind !== undefined ? { hubBindHost: nextBind } : {}) };
      });
      if (saved.mode === "custom") {
        setShowCustom(true);
        setCustomDraft(saved.customOrigin ?? "");
      } else {
        setShowCustom(false);
      }
      toast.show(t("reportExport.shareAddressSaved"), { variant: "success" });
    } catch (failure) {
      setError(t("reportExport.shareAddressFailed", { message: errorMessage(failure, "") }));
    } finally {
      setSavingConfig(false);
    }
  };

  const runExport = async (targetMode: ShareMode, options: { refresh?: boolean; keepServing?: boolean } = {}) => {
    if (!single || busy) return;
    setBusy(true);
    setError(null);
    try {
      const result = await exportReport(toReportExportRpcInput({
        scope: { kind: "design", key: single.key, slug: single.slug },
        mode: targetMode,
        ...(targetMode === "lan" && shareConfig.mode === "local" ? { local: true } : {}),
      }));
      if (targetMode === "static" && options.keepServing) {
        setOfflineResult(result);
        refreshRecords();
        toast.show(t("reportExport.offlineExportedToast"), { variant: "success" });
        return;
      }
      setCreated(result);
      refreshRecords();
      if (options.refresh) {
        toast.show(t("reportExport.refreshedToast"), { variant: "success" });
        return;
      }
      const formatted = formatForPanel(result.url);
      const copied = targetMode === "lan" && formatted ? await copyShareUrl(formatted) : false;
      toast.show(copied ? t("reportExport.doneAndCopiedToast") : t("reportExport.doneToast"), { variant: "success" });
    } catch (failure) {
      setError(errorMessage(failure, t("reportExport.failed")));
    } finally {
      setBusy(false);
    }
  };

  const submit = () => runExport(mode);

  const copyUrl = async (url: string) => {
    const ok = await copyShareUrl(url);
    toast.show(t(ok ? "reportExport.copied" : "reportExport.copyFailed"), { variant: ok ? "success" : "error" });
  };

  const stopOne = async (id: string) => {
    if (stopBusy) return;
    setStopBusy(id);
    setError(null);
    try {
      const stopped = await stopReport({ id });
      queryClient.setQueryData<ReportListData>(exportsQueryKey, current => current
        ? { ...current, exports: current.exports.map(record => record.id === id ? { ...record, status: stopped.status } : record) }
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
    try {
      await openExternalLink(url);
    } catch (failure) {
      toast.show(t("launchUi.openFailed", { error: errorMessage(failure, "") }), { variant: "error" });
    }
  };

  const shareActions = (url: string, id: string, canStop: boolean) => <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.sm }}>
    <Button theme={theme} label={t("reportExport.copy")} icon="Copy" size="sm" compact={compact} onPress={() => void copyUrl(url)} />
    <Button theme={theme} label={t("reportExport.openInBrowser")} icon="ExternalLink" size="sm" compact={compact} onPress={() => void openInBrowser(url)} />
    {canStop ? <Button theme={theme} label={stopBusy === id ? t("reportExport.stopping") : t("reportExport.stop")} icon="Square" size="sm" compact={compact} tone="danger"
      busy={stopBusy === id} disabled={stopBusy !== null} onPress={() => void stopOne(id)} /> : null}
  </View>;

  const livePill = <Badge theme={theme} label={t("reportExport.statusServing")} tone="success" />;

  const lanCandidate = hostCandidates.find(candidate => candidate.kind === "lan") ?? hostCandidates.find(candidate => candidate.kind !== "local");
  const otherCandidates = hostCandidates.filter(candidate => candidate.kind !== "local" && candidate.address !== lanCandidate?.address);
  const hubBindHost = reportsQuery.data?.hubBindHost ?? null;
  const allowAllInterfaces = shareConfig.allowAllInterfaces === true;
  const configBar = reportsQuery.data ? <View style={[{ gap: space.xs, borderWidth: hairline, borderColor: colors.border, borderRadius: radius.lg, backgroundColor: colors.surface1, padding: space.md }, cardElevation(theme)]}>
    <Text style={{ color: colors.foreground, fontSize: fontSize.small, fontWeight: "600" }}>{t("reportExport.shareAddressLabel")}</Text>
    <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 17 }}>
      {t("reportExport.hubBindHost", { host: hubBindHost ?? t("reportExport.hubBindHostNone") })}
    </Text>
    <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.xs }}>
      <Chip theme={theme} compact={compact} label={lanCandidate ? t("reportExport.shareModeLan", { address: lanCandidate.address }) : t("reportExport.shareModeLanUnavailable")}
        selected={!showCustom && shareConfig.mode === "lan"} onPress={() => void persistShareConfig({ ...shareConfig, mode: "lan" })} />
      <Chip theme={theme} compact={compact} label={t("reportExport.shareModeLocal")}
        selected={!showCustom && shareConfig.mode === "local"} onPress={() => void persistShareConfig({ ...shareConfig, mode: "local" })} />
      {otherCandidates.map(candidate => <Chip key={candidate.address} theme={theme} compact={compact} label={candidate.address}
        selected={!showCustom && shareConfig.mode === "custom" && shareConfig.customOrigin === candidate.address}
        onPress={() => void persistShareConfig({ ...shareConfig, mode: "custom", customOrigin: candidate.address })} />)}
      <Chip theme={theme} compact={compact} label={t("reportExport.shareModeCustom")} selected={showCustom || shareConfig.mode === "custom"} onPress={() => setShowCustom(true)} />
    </View>
    <Pressable accessibilityRole="checkbox" accessibilityLabel={t("reportExport.allowAllInterfaces")} accessibilityState={{ checked: allowAllInterfaces }}
      disabled={savingConfig} onPress={() => void persistShareConfig({ ...shareConfig, allowAllInterfaces: !allowAllInterfaces })}
      style={state => ({ flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: compact ? control.compactMd : 34, opacity: savingConfig ? 0.6 : hoverable(state).pressed ? 0.8 : 1 })}>
      <Icon name={allowAllInterfaces ? "SquareCheck" : "Square"} size={iconSize.lg} color={allowAllInterfaces ? toneColor(theme, "accent", "mark") : colors.foregroundMuted} />
      <Text style={{ color: colors.foreground, fontSize: fontSize.small, fontWeight: allowAllInterfaces ? "600" : "400" }}>{t("reportExport.allowAllInterfaces")}</Text>
    </Pressable>
    {showCustom ? <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
      <InlineInput
        theme={theme}
        value={customDraft}
        onChangeText={setCustomDraft}
        placeholder={t("reportExport.customOriginPlaceholder")}
        accessibilityLabel={t("reportExport.customOriginLabel")}
        minHeight={compact ? control.compactMd : 36}
        style={{ flex: 1, minWidth: 0, backgroundColor: colors.surface0 }}
      />
      <Button theme={theme} label={savingConfig ? t("reportExport.saving") : t("reportExport.saveShareAddress")} size="sm" compact={compact} variant="primary"
        busy={savingConfig} disabled={savingConfig || !customDraft.trim()} onPress={() => void persistShareConfig({ ...shareConfig, mode: "custom", customOrigin: customDraft.trim() })} />
    </View> : null}
    <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 17 }}>{t("reportExport.shareAddressHint")}</Text>
  </View> : null;

  const currentUrl = currentSingle?.url;
  const currentDisplayUrl = formatForPanel(currentUrl);
  const singleBody = single ? <>
    <View style={[{ gap: space.xs, borderWidth: hairline, borderColor: colors.border, borderRadius: radius.lg, backgroundColor: colors.surface1, padding: space.md }, cardElevation(theme)]}>
      <View style={{ flexDirection: "row", alignItems: "flex-start", gap: space.sm }}>
        <Text numberOfLines={2} style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.body, fontWeight: "700" }}>{single.title || single.slug}</Text>
        {currentSingle && currentDisplayUrl && !currentUrl?.startsWith("file://") ? livePill : null}
      </View>
      <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 17 }}>{t("reportExport.privacyHint")}</Text>
    </View>
    {currentSingle && currentDisplayUrl ? <View style={{ borderWidth: hairline, borderColor: toneColor(theme, "success", "line"), backgroundColor: toneColor(theme, "success", "soft"), borderRadius: radius.lg, padding: space.md, gap: space.sm }}>
      <Text selectable style={{ color: colors.foreground, fontSize: fontSize.small }}>{currentDisplayUrl}</Text>
      {shareActions(currentDisplayUrl, currentSingle.id, currentSingle.status === "serving")}
      {currentSingle.status === "serving" ? <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.sm }}>
        <Button theme={theme} label={t("reportExport.refreshSnapshot")} icon="RefreshCw" size="sm" compact={compact} busy={busy} disabled={busy || stopBusy !== null} onPress={() => void runExport("lan", { refresh: true })} />
        <Button theme={theme} label={t("reportExport.exportOffline")} icon="FolderInput" size="sm" compact={compact} disabled={busy || stopBusy !== null} onPress={() => void runExport("static", { keepServing: true })} />
      </View> : null}
      {currentUrl?.startsWith("file://") ? <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 17 }}>{t("reportExport.resultOfflineHint")}</Text> : null}
      {offlineResult && offlineResult.url.startsWith("file://") && currentSingle.status === "serving" ? <View style={{ marginTop: space.xs, paddingTop: space.sm, borderTopWidth: hairline, borderTopColor: colors.border, gap: space.xs }}>
        <Text selectable style={{ color: colors.foreground, fontSize: fontSize.meta }}>{offlineResult.url}</Text>
        <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 17 }}>{t("reportExport.resultOfflineHint")}</Text>
      </View> : null}
    </View> : <>
      <View style={{ gap: space.xs }}>
        <Text style={{ color: colors.foreground, fontSize: fontSize.small, fontWeight: "600" }}>{t("reportExport.modeLabel")}</Text>
        <Segmented theme={theme} compact={compact} value={mode} accessibilityLabel={t("reportExport.modeLabel")}
          options={SHARE_MODES.map(value => ({ value, label: value === "lan" ? t("reportExport.singleModeLan") : t("reportExport.singleModeStatic") }))} onChange={setMode} />
        <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 17 }}>{mode === "lan" ? t("reportExport.modeLanHint") : t("reportExport.modeStaticHint")}</Text>
      </View>
      <Button theme={theme} label={busy ? t("reportExport.exporting") : mode === "lan" ? t("reportExport.submitLan") : t("reportExport.singleSubmitStatic")}
        icon={mode === "lan" ? "Share2" : "FolderInput"} variant="primary" compact={compact} grow busy={busy} disabled={busy} onPress={() => void submit()} />
    </>}
  </> : null;

  const activeBody = reportsQuery.isPending ? <Skeleton theme={theme} rows={3} />
    : reportsQuery.isError ? <Banner theme={theme} tone="danger" message={t("reportExport.listFailed", { message: errorMessage(reportsQuery.error, "") })}
      action={{ label: t("reportExport.retry"), onPress: () => void reportsQuery.refetch() }} />
      : serving.length === 0 ? <EmptyState theme={theme} icon="Share2" tone="neutral" title={t("reportExport.emptyTitle")} message={t("reportExport.emptyMessage")} />
        : <>
          <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "600" }}>{t("reportExport.activeCount", { count: serving.length })}</Text>
          {serving.map(record => {
            const url = formatForPanel(record.url);
            return <View key={record.id} style={[{ borderWidth: hairline, borderColor: colors.border, borderRadius: radius.md, backgroundColor: colors.surface1, padding: space.md, gap: space.sm }, cardElevation(theme)]}>
              <View style={{ flexDirection: "row", alignItems: "flex-start", gap: space.sm }}>
                <Text numberOfLines={2} style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.body, fontWeight: "700" }}>{record.title}</Text>
                {livePill}
              </View>
              {url ? <Text selectable style={{ color: toneColor(theme, "accent", "text"), fontSize: fontSize.meta, flexShrink: 1 }}>{url}</Text> : null}
              {url ? shareActions(url, record.id, true) : null}
            </View>;
          })}
          <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, textAlign: "center", lineHeight: 17 }}>{t("reportExport.footerHint")}</Text>
        </>;

  const addressSettings = reportsQuery.data ? <View style={{ gap: space.xs }}>
    <Pressable testID="share-address-settings-toggle" accessibilityRole="button" accessibilityLabel={t("reportExport.shareAddressSettings")} accessibilityState={{ expanded: showAddressConfig }}
      onPress={() => setShowAddressConfig(value => !value)}
      style={state => {
        const { pressed, hovered } = hoverable(state);
        return { flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: compact ? control.compactLg : 40, paddingHorizontal: space.md, borderRadius: radius.md,
          borderWidth: hairline, borderColor: hovered ? colors.foregroundMuted : colors.border, backgroundColor: pressed || hovered ? colors.surface2 : colors.surface1 };
      }}>
      <Icon name="Settings2" size={iconSize.md} color={colors.foregroundMuted} />
      <Text style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.small, fontWeight: "600" }}>{t("reportExport.shareAddressSettings")}</Text>
      <Icon name={showAddressConfig ? "ChevronUp" : "ChevronDown"} size={iconSize.md} color={colors.foregroundMuted} />
    </Pressable>
    {showAddressConfig ? configBar : null}
  </View> : null;
  return <Modal title={single ? t("reportExport.singleTitle") : t("reportExport.title")} open={open} onOpenChange={value => { if (!value) onClose(); }}>
    <Modal.Content scrollable={false} contentContainerStyle={{ padding: 0, gap: 0 }}>
      <View style={Platform.OS === "web" ? { maxHeight: "85vh" as never } : { maxHeight: Math.max(320, Math.round(windowHeight * 0.85)) }}>
        {error ? <View style={{ paddingHorizontal: space.lg, paddingTop: space.lg }}><Banner theme={theme} tone="danger" message={error} onDismiss={() => setError(null)} /></View> : null}
        <ScrollView style={{ flexGrow: 0, flexShrink: 1 }} keyboardShouldPersistTaps="handled" contentContainerStyle={{ padding: space.lg, gap: space.md }}>
          {single ? <>{singleBody}{addressSettings}</> : <>{activeBody}{addressSettings}</>}
        </ScrollView>
      </View>
    </Modal.Content>
  </Modal>;
}
