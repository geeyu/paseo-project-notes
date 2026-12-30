import { t } from "../shared/text";
import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon, ScrollView, copyText, useToast } from "@getpaseo/plugin/client/ui";
import { openExternalLink } from "./open-url";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { Pressable, Text, View, useWindowDimensions } from "react-native";
import {
  defaultShareHostConfig, formatShareUrl, isShareHostUsable, toReportExportRpcInput,
  type ExportRecord, type ReportExportResult, type ShareHostCandidate, type ShareHostConfig,
} from "../shared/report-schema";
import { reportExportRpc, reportListRpc, reportShareConfigRpc, reportStopRpc } from "../shared/report-rpc";
import { AdaptiveModal, Badge, Banner, Button, Chip, EmptyState, InlineInput, Segmented, Skeleton, cardElevation, control, errorMessage, fontSize, hairline, hoverable, iconSize, radius, space, toneColor } from "./kit";
import { copyTextToClipboard, readWebLocationHostname, webViewportMaxHeight } from "./platform/capabilities";
import { useInsideNativeOverlayBoundary } from "./platform/overlay-portal";
import { queryKeys, usePluginQueryClient } from "./queries/keys";

type ShareMode = "lan" | "static";
const SHARE_MODES: readonly ShareMode[] = ["lan", "static"];
type ReportListData = { exports: ExportRecord[]; shareConfig: ShareHostConfig; hostCandidates: ShareHostCandidate[]; hubBindHost?: string | null };

/**
 * Share links reuse the configured address mode. The legacy single-arg form still rewrites a remote web host,
 * but never an internal hostname such as `app` or `file`.
 */
export function displayShareUrl(rawUrl: string, config?: ShareHostConfig, candidates: readonly ShareHostCandidate[] = []): string {
  if (config) return formatShareUrl(rawUrl, config, candidates);
  const hostname = readWebLocationHostname();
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
  return copyTextToClipboard(url, typeof copyText === "function" ? copyText : undefined);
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
  const queryClient = usePluginQueryClient();
  const exportReport = useRpc(reportExportRpc);
  const listReports = useRpc(reportListRpc);
  const stopReport = useRpc(reportStopRpc);
  const saveShareConfigRpc = useRpc(reportShareConfigRpc);
  const single = singleDesign;
  const [mode, setMode] = useState<ShareMode>("lan");
  const [busyKind, setBusyKind] = useState<ShareMode | null>(null);
  const busy = busyKind !== null;
  const [stopBusy, setStopBusy] = useState<string | null>(null);
  const [savingConfig, setSavingConfig] = useState(false);
  const [showCustom, setShowCustom] = useState(false);
  const [showAddressConfig, setShowAddressConfig] = useState(false);
  const [customDraft, setCustomDraft] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [created, setCreated] = useState<ReportExportResult | null>(null);
  const [offlineResult, setOfflineResult] = useState<ReportExportResult | null>(null);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);
  useEffect(() => {
    if (!open) return;
    setError(null);
    setCreated(null);
    setOfflineResult(null);
    setMode("lan");
    setBusyKind(null);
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

  const lanCandidate = hostCandidates.find(candidate => candidate.kind === "lan") ?? hostCandidates.find(candidate => candidate.kind !== "local");
  const otherCandidates = hostCandidates.filter(candidate => candidate.kind !== "local" && candidate.address !== lanCandidate?.address);

  const persistShareConfig = async (next: ShareHostConfig) => {
    if (savingConfig) return;
    if (next.mode === "lan" && !lanCandidate) return;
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
      if (!mountedRef.current) return;
      if (saved.mode === "custom") {
        setShowCustom(true);
        setCustomDraft(saved.customOrigin ?? "");
      } else {
        setShowCustom(false);
      }
      toast.show(t("reportExport.shareAddressSaved"), { variant: "success" });
    } catch (failure) {
      if (mountedRef.current) setError(t("reportExport.shareAddressFailed", { message: errorMessage(failure, "") }));
    } finally {
      if (mountedRef.current) setSavingConfig(false);
    }
  };

  const runExport = async (targetMode: ShareMode, options: { refresh?: boolean; keepServing?: boolean } = {}) => {
    if (!single || busyKind !== null) return;
    setBusyKind(targetMode);
    setError(null);
    try {
      const result = await exportReport(toReportExportRpcInput({
        scope: { kind: "design", key: single.key, slug: single.slug },
        mode: targetMode,
        ...(targetMode === "lan" && shareConfig.mode === "local" ? { local: true } : {}),
      }));
      if (targetMode === "static" && options.keepServing) {
        refreshRecords();
        if (!mountedRef.current) return;
        setOfflineResult(result);
        toast.show(t("reportExport.offlineExportedToast"), { variant: "success" });
        return;
      }
      refreshRecords();
      if (!mountedRef.current) return;
      setCreated(result);
      if (options.refresh) {
        toast.show(t("reportExport.refreshedToast"), { variant: "success" });
        return;
      }
      const formatted = formatForPanel(result.url);
      const copied = targetMode === "lan" && formatted ? await copyShareUrl(formatted) : false;
      if (mountedRef.current) {
        toast.show(copied ? t("reportExport.doneAndCopiedToast") : t("reportExport.doneToast"), { variant: "success" });
      }
    } catch (failure) {
      if (mountedRef.current) setError(errorMessage(failure, t("reportExport.failed")));
    } finally {
      if (mountedRef.current) setBusyKind(null);
    }
  };

  const submit = () => runExport(mode);

  const copyUrl = async (url: string) => {
    const ok = await copyShareUrl(url);
    if (mountedRef.current) toast.show(t(ok ? "reportExport.copied" : "reportExport.copyFailed"), { variant: ok ? "success" : "error" });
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
      if (!mountedRef.current) return;
      setCreated(current => current && current.id === id ? null : current);
      toast.show(t("reportExport.stopDone"), { variant: "success" });
    } catch (failure) {
      if (mountedRef.current) setError(errorMessage(failure, t("reportExport.stopFailed")));
    } finally {
      if (mountedRef.current) setStopBusy(null);
    }
  };

  const openInBrowser = async (url: string) => {
    try {
      await openExternalLink(url);
    } catch (failure) {
      if (mountedRef.current) toast.show(t("launchUi.openFailed", { error: errorMessage(failure, "") }), { variant: "error" });
    }
  };

  const shareActions = (url: string, id: string, canStop: boolean) => {
    const hasUrl = Boolean(url);
    const canOpenInBrowser = /^https?:\/\//i.test(url);
    if (!hasUrl && !canStop) return null;
    return <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.sm }}>
      {hasUrl ? <Button theme={theme} label={t("reportExport.copy")} icon="Copy" size="sm" compact={compact} onPress={() => void copyUrl(url)} /> : null}
      {canOpenInBrowser ? <Button theme={theme} label={t("reportExport.openInBrowser")} icon="ExternalLink" size="sm" compact={compact} onPress={() => void openInBrowser(url)} /> : null}
      {canStop ? <Button theme={theme} label={stopBusy === id ? t("reportExport.stopping") : t("reportExport.stop")} icon="Square" size="sm" compact={compact} tone="danger"
        busy={stopBusy === id} disabled={stopBusy !== null} onPress={() => void stopOne(id)} /> : null}
    </View>;
  };

  const livePill = <Badge theme={theme} label={t("reportExport.statusServing")} tone="success" />;

  const lanDisabled = !lanCandidate || savingConfig;
  const hubBindHost = reportsQuery.data?.hubBindHost ?? null;
  const allowAllInterfaces = shareConfig.allowAllInterfaces === true;
  const submitCustomOrigin = () => {
    const trimmed = customDraft.trim();
    if (!savingConfig && trimmed) void persistShareConfig({ ...shareConfig, mode: "custom", customOrigin: trimmed });
  };
  const configBar = reportsQuery.data ? <View style={[{ gap: space.xs, borderWidth: hairline, borderColor: colors.border, borderRadius: radius.lg, backgroundColor: colors.surface1, padding: space.md }, cardElevation(theme)]}>
    <Text style={{ color: colors.foreground, fontSize: fontSize.small, fontWeight: "600" }}>{t("reportExport.shareAddressLabel")}</Text>
    <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 17 }}>
      {t("reportExport.hubBindHost", { host: hubBindHost ?? t("reportExport.hubBindHostNone") })}
    </Text>
    <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.xs }}>
      <View style={lanDisabled ? { opacity: 0.45 } : undefined} accessibilityState={lanDisabled ? { disabled: true } : undefined}>
        <Chip theme={theme} compact={compact} label={lanCandidate ? t("reportExport.shareModeLan", { address: lanCandidate.address }) : t("reportExport.shareModeLanUnavailable")}
          selected={!showCustom && shareConfig.mode === "lan"} onPress={lanDisabled ? undefined : () => void persistShareConfig({ ...shareConfig, mode: "lan" })} />
      </View>
      <View style={savingConfig ? { opacity: 0.45 } : undefined} accessibilityState={savingConfig ? { disabled: true } : undefined}>
        <Chip theme={theme} compact={compact} label={t("reportExport.shareModeLocal")}
          selected={!showCustom && shareConfig.mode === "local"} onPress={savingConfig ? undefined : () => void persistShareConfig({ ...shareConfig, mode: "local" })} />
      </View>
      {otherCandidates.map(candidate => <View key={candidate.address} style={savingConfig ? { opacity: 0.45 } : undefined} accessibilityState={savingConfig ? { disabled: true } : undefined}>
        <Chip theme={theme} compact={compact} label={candidate.address}
          selected={!showCustom && shareConfig.mode === "custom" && shareConfig.customOrigin === candidate.address}
          onPress={savingConfig ? undefined : () => void persistShareConfig({ ...shareConfig, mode: "custom", customOrigin: candidate.address })} />
      </View>)}
      <View style={savingConfig ? { opacity: 0.45 } : undefined} accessibilityState={savingConfig ? { disabled: true } : undefined}>
        <Chip theme={theme} compact={compact} label={t("reportExport.shareModeCustom")} selected={showCustom || shareConfig.mode === "custom"} onPress={savingConfig ? undefined : () => setShowCustom(true)} />
      </View>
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
        onSubmitEditing={submitCustomOrigin}
        placeholder={t("reportExport.customOriginPlaceholder")}
        accessibilityLabel={t("reportExport.customOriginLabel")}
        minHeight={compact ? control.compactMd : 36}
        style={{ flex: 1, minWidth: 0, backgroundColor: colors.surface0 }}
      />
      <Button theme={theme} label={savingConfig ? t("reportExport.saving") : t("reportExport.saveShareAddress")} size="sm" compact={compact} variant="primary"
        busy={savingConfig} disabled={savingConfig || !customDraft.trim()} onPress={submitCustomOrigin} />
    </View> : null}
    <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 17 }}>{t("reportExport.shareAddressHint")}</Text>
  </View> : null;

  const currentUrl = currentSingle?.url;
  const currentDisplayUrl = formatForPanel(currentUrl);
  const singleBody = single ? <>
    <View style={[{ gap: space.xs, borderWidth: hairline, borderColor: colors.border, borderRadius: radius.lg, backgroundColor: colors.surface1, padding: space.md }, cardElevation(theme)]}>
      <View style={{ flexDirection: "row", alignItems: "flex-start", gap: space.sm }}>
        <Text numberOfLines={2} style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.body, fontWeight: "700" }}>{single.title || single.slug}</Text>
        {currentSingle && currentSingle.status === "serving" && !currentUrl?.startsWith("file://") ? livePill : null}
      </View>
      <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 17 }}>{t("reportExport.privacyHint")}</Text>
    </View>
    {currentSingle && (currentDisplayUrl || currentSingle.status === "serving") ? <View style={{ borderWidth: hairline, borderColor: toneColor(theme, "success", "line"), backgroundColor: toneColor(theme, "success", "soft"), borderRadius: radius.lg, padding: space.md, gap: space.sm }}>
      {currentDisplayUrl ? <Text selectable style={{ color: colors.foreground, fontSize: fontSize.small }}>{currentDisplayUrl}</Text> : null}
      {shareActions(currentDisplayUrl, currentSingle.id, currentSingle.status === "serving")}
      {currentSingle.status === "serving" ? <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.sm }}>
        <Button theme={theme} label={t("reportExport.refreshSnapshot")} icon="RefreshCw" size="sm" compact={compact} busy={busyKind === "lan"} disabled={busy || stopBusy !== null} onPress={() => void runExport("lan", { refresh: true })} />
        <Button theme={theme} label={t("reportExport.exportOffline")} icon="FolderInput" size="sm" compact={compact} busy={busyKind === "static"} disabled={busy || stopBusy !== null} onPress={() => void runExport("static", { keepServing: true })} />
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
        icon={mode === "lan" ? "Share2" : "FolderInput"} variant="primary" compact={compact} grow busy={busyKind === mode} disabled={busy} onPress={() => void submit()} />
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
              {shareActions(url, record.id, true)}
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
  const insideNativeBoundary = useInsideNativeOverlayBoundary();
  const panelBody = single ? <>{singleBody}{addressSettings}</> : <>{activeBody}{addressSettings}</>;
  return <AdaptiveModal
    theme={theme}
    title={single ? t("reportExport.singleTitle") : t("reportExport.title")}
    open={open}
    onOpenChange={value => { if (!value) onClose(); }}
    scrollable={insideNativeBoundary}
    layer="MODAL"
    dismissible={!busy && !stopBusy && !savingConfig}
    contentContainerStyle={insideNativeBoundary ? { padding: space.lg, gap: space.md } : { padding: 0, gap: 0 }}
  >
    {insideNativeBoundary ? (
      <>
        {error ? <Banner theme={theme} tone="danger" message={error} onDismiss={() => setError(null)} /> : null}
        {panelBody}
      </>
    ) : (
      <View style={[{ flexShrink: 1, minHeight: 0 }, webViewportMaxHeight(windowHeight, 0.85, 320)]}>
        {error ? <View style={{ paddingHorizontal: space.lg, paddingTop: space.lg }}><Banner theme={theme} tone="danger" message={error} onDismiss={() => setError(null)} /></View> : null}
        <ScrollView style={{ flexGrow: 0, flexShrink: 1 }} keyboardShouldPersistTaps="handled" contentContainerStyle={{ padding: space.lg, gap: space.md }}>
          {panelBody}
        </ScrollView>
      </View>
    )}
  </AdaptiveModal>;
}
